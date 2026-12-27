//! Debounced file watching with ignore filtering and coalescing.
//!
//! Two strategies: the platform's native recursive watch (FSEvents on macOS,
//! ReadDirectoryChangesW on Windows), or one non-recursive watch per directory
//! that skips explicitly excluded directories (Linux, where a recursive
//! inotify watch would register every excluded dependency/build directory and
//! exhaust `max_user_watches`). Ignored directories remain watched for filenames.
//!
//! When the OS watcher cannot start or runs out of watches (inotify limits
//! used up, a file system without change notifications), the same directories
//! are polled instead.

#[cfg(any(windows, test))]
mod recursive_set;
#[cfg(windows)]
pub use recursive_set::RecursiveWatchSet;

use crate::FsBatch;
use crate::rules::{ExcludeMatcher, GitignoreStack};
use ide_core::{IdeError, IdeEvent, IdeResult, SharedSink, Subtrees};
use notify::event::{CreateKind, DataChange, ModifyKind, RemoveKind, RenameMode};
use notify::{ErrorKind, Event, EventKind, PollWatcher, RecommendedWatcher, RecursiveMode, WatcherKind};
use parking_lot::{Condvar, Mutex, RwLock};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const DEBOUNCE: Duration = Duration::from_millis(100);
/// Upper bound on how long a continuous stream of events is held back.
const MAX_DELAY: Duration = Duration::from_millis(1000);
/// How often the polling fallback rescans the watched directories.
const POLL_INTERVAL: Duration = Duration::from_secs(2);
/// Directories watched synchronously in [`Watcher::start`] before handing the
/// remainder of a large tree to the watcher thread.
const SYNC_WATCH_BUDGET: usize = 256;
/// How many times within [`REWATCH_WINDOW`] the root watch is registered again after
/// the OS watcher reported an error, before the failure is surfaced instead.
const MAX_REWATCHES: usize = 3;
const REWATCH_WINDOW: Duration = Duration::from_secs(60);

/// Files and folders added to one batch for folders the OS reported without their contents, per side
/// (arrived, gone). At this size a rename costs the listeners what a `git checkout` of as many files
/// does, which arrives as one batch too; larger checkouts are split over several.
const FOLDER_FILE_LIMIT: usize = 10_000;

/// How directories are registered with the OS.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WatchMode {
    /// One recursive watch on the root.
    Recursive,
    /// One non-recursive watch per directory, skipping explicit exclusions;
    /// new directories are picked up as they appear.
    PerDirectory,
    /// The root's own entries only (loose files edited outside a project).
    Flat,
}

impl Default for WatchMode {
    fn default() -> Self {
        if cfg!(target_os = "linux") { Self::PerDirectory } else { Self::Recursive }
    }
}

type OnChange = Box<dyn Fn(&FsBatch) + Send + Sync>;
type Emit = Arc<dyn Fn(&FsBatch) + Send + Sync>;
/// The files known below any of the given folders (sorted); `None` past the limit or when they
/// cannot be told right now.
type KnownFiles = Box<dyn Fn(&[PathBuf], usize) -> Option<Vec<PathBuf>> + Send + Sync>;

/// Debounced watcher. Emits `IdeEvent::FsChanged` to `sink` and invokes
/// `on_change` (used by the index) with the same batch. Stops when dropped;
/// no callback runs after `drop` returns.
pub struct Watcher {
    root: PathBuf,
    inner: Inner,
    excludes: SharedExcludes,
    rules: Arc<GitignoreStack>,
    polling: Option<String>,
}

type SharedExcludes = Arc<RwLock<ExcludeMatcher>>;

struct Inner {
    state: Arc<DirState>,
    thread: Option<JoinHandle<()>>,
}

impl Watcher {
    pub fn start(root: &Path, excludes: Vec<String>, sink: SharedSink, on_change: OnChange) -> IdeResult<Self> {
        Self::start_with(root, excludes, sink, on_change, WatchMode::default())
    }

    pub fn start_with(
        root: &Path,
        excludes: Vec<String>,
        sink: SharedSink,
        on_change: OnChange,
        mode: WatchMode,
    ) -> IdeResult<Self> {
        let root = ide_core::canonicalize(root)?;
        let filter = EventFilter::new(root.clone(), &excludes);
        let shared = filter.excludes.clone();
        let rules = filter.gitignore.clone();
        let emit: Emit = Arc::new(move |batch: &FsBatch| {
            // VCS-metadata-only batches (`batch.vcs`) carry no worktree paths:
            // consumers that refresh on any `fsChanged` would reschedule purely
            // from the backend's own `.git/index` write.
            if !(batch.created.is_empty()
                && batch.modified.is_empty()
                && batch.removed.is_empty()
                && batch.ignore_rules.is_empty())
            {
                sink.emit(IdeEvent::FsChanged {
                    created: batch.created.iter().map(Into::into).collect(),
                    modified: batch.modified.iter().map(Into::into).collect(),
                    removed: batch.removed.iter().map(Into::into).collect(),
                    ignore_rules: batch.ignore_rules.iter().map(Into::into).collect(),
                });
            }
            if !batch.excluded_dirs.is_empty() {
                sink.emit(IdeEvent::ExcludedDirsChanged { dirs: batch.excluded_dirs.iter().map(Into::into).collect() });
            }
            on_change(batch);
        });
        let (inner, polling) = match Self::start_native(&root, filter.clone(), emit.clone(), mode) {
            Ok(inner) => (inner, None),
            // Rather than failing to open the project, keep it in sync a little later.
            Err(e) => {
                tracing::warn!("{e}; polling {} for changes instead", root.display());
                (Self::start_polling(&root, filter, emit, mode)?, Some(e.message))
            }
        };
        Ok(Self { root, inner, excludes: shared, rules, polling })
    }

    /// Where the files of a folder that is gone from the disk are looked up: the project index, which
    /// hears of a batch after this. Without it, folders are reported alone. (Reload from Disk's
    /// `disk_changes` waits for the index and walks folders of any size, which the watcher can't.)
    pub fn set_known_files(&self, known: KnownFiles) {
        let _ = self.inner.state.known_files.set(known);
    }

    /// Why changes are polled for instead of reported by the OS; `None` when they are.
    pub fn polling(&self) -> Option<&str> {
        self.polling.as_deref()
    }

    /// A watch failure past startup: the OS watch limit ran out mid-tree, and the
    /// whole tree is polled from then on, as directories past the limit would
    /// never sync (issue #1915); or the root watch kept failing and could not be
    /// registered again. `None` while every directory has a live watch.
    pub fn unwatched_reason(&self) -> Option<String> {
        self.inner.state.exhausted.lock().clone()
    }

    /// Replaces the exclude globs (Settings › Project Structure / File Types
    /// changed): later events below newly excluded folders are dropped. In
    /// per-directory mode, newly excluded directories are unwatched immediately,
    /// and folders no longer excluded are watched once they change.
    pub fn set_excludes(&self, excludes: &[String]) {
        *self.excludes.write() = ExcludeMatcher::new(excludes);
        if self.inner.state.mode == WatchMode::PerDirectory {
            let watched: Vec<PathBuf> = self.inner.state.watched.lock().iter().cloned().collect();
            for dir in watched {
                if dir != self.root && !self.inner.state.filter.should_watch_dir(&dir) {
                    self.inner.state.remove_watch(&dir);
                }
            }
        }
    }

    /// Explicit refresh for writes to Git common metadata outside the watched root.
    pub fn reload_ignore_rules(&self) {
        self.rules.reload_repo_level();
        // Outside a repository, everything cached up to the filesystem root may have probed for a
        // `.git` that now exists (`git init`). `/` is no ancestor of `C:\…` on Windows, so take
        // the watch root's own topmost ancestor.
        let top = self.root.ancestors().last().unwrap_or(&self.root);
        let origin = self.rules.repo_root().unwrap_or(top);
        self.rules.invalidate_tree(origin);
        // After `git init`, a listing may have cached a nested stack whose keys
        // stop at the new `.git` and never include `top`. Drop the watched tree
        // itself too, which also covers a Windows `C:\` vs `\\?\C:\` mismatch.
        if origin != self.root.as_path() {
            self.rules.invalidate_tree(&self.root);
        }
    }

    /// The watched directory (canonical).
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Whether an ordinary file can produce a change in this watcher's batch
    /// (including the ignored-file bucket). Excluded files and paths outside
    /// a flat watch need a different source of notifications.
    pub fn covers_file(&self, path: &Path) -> bool {
        covers_file(&self.root, self.inner.state.mode == WatchMode::Flat, &self.excludes, path)
    }

    /// Repository enclosing the watched root, if any.
    pub fn repo_root(&self) -> Option<&Path> {
        self.rules.repo_root()
    }

    /// Shared ignore rules for the watched root (kept current by watcher events).
    pub fn ignore_rules(&self) -> Arc<GitignoreStack> {
        self.rules.clone()
    }

    /// [`crate::read_dir`] reusing this watcher's ignore rules for directories below its root.
    /// They are invalidated by the watcher's own events, so expanding folder after folder does not
    /// look for `.git` and re-read every `.gitignore` up to the repository root each time.
    pub fn read_dir(&self, dir: &Path, excludes: &[String]) -> IdeResult<Vec<crate::FileEntry>> {
        let inside = dir.starts_with(&self.root);
        crate::read_dir_with(dir, excludes, inside.then_some(&*self.rules), inside.then_some(self.root.as_path()))
    }

    /// Reports changes found without the OS (Reload from Disk comparing the disk with the index
    /// after events were dropped): they go through the same queue, filters and callbacks as the
    /// watcher's own events, so the index, the language servers and open editors all hear of them.
    pub fn report(&self, created: &[PathBuf], modified: &[PathBuf], removed: &[PathBuf]) {
        let state = &self.inner.state;
        if state.mode == WatchMode::PerDirectory {
            // Folders whose watches went with the dropped events (or were created meanwhile): the
            // topmost one is watched again, with everything below it.
            let watched = state.watched.lock();
            let dirs: BTreeSet<PathBuf> = created
                .iter()
                .chain(modified)
                .filter_map(|p| p.parent())
                .filter_map(|dir| {
                    dir.ancestors().take_while(|d| d.starts_with(&self.root) && !watched.contains(*d)).last()
                })
                .map(Path::to_path_buf)
                .collect();
            drop(watched);
            if !dirs.is_empty() {
                state.enqueue(Event {
                    paths: dirs.into_iter().collect(),
                    ..Event::new(EventKind::Create(CreateKind::Folder))
                });
            }
        }
        let kinds = [
            (created, EventKind::Create(CreateKind::File)),
            (modified, EventKind::Modify(ModifyKind::Data(DataChange::Content))),
            (removed, EventKind::Remove(RemoveKind::File)),
        ];
        for (paths, kind) in kinds {
            if !paths.is_empty() {
                state.enqueue(Event { paths: paths.to_vec(), ..Event::new(kind) });
            }
        }
    }

    /// Number of OS-level watches (1 in recursive and flat mode).
    pub fn watch_count(&self) -> usize {
        self.inner.state.watched.lock().len()
    }

    fn start_native(root: &Path, filter: EventFilter, emit: Emit, mode: WatchMode) -> IdeResult<Inner> {
        Self::start_queued::<RecommendedWatcher>(root, filter, emit, mode, notify::Config::default())
    }

    /// Polls per directory unless flat: a recursive poll would rescan
    /// `node_modules` and `target` every round.
    fn start_polling(root: &Path, filter: EventFilter, emit: Emit, mode: WatchMode) -> IdeResult<Inner> {
        let config = notify::Config::default().with_poll_interval(POLL_INTERVAL);
        let mode = if mode == WatchMode::Flat { mode } else { WatchMode::PerDirectory };
        Self::start_queued::<PollWatcher>(root, filter, emit, mode, config)
    }

    fn start_queued<W: notify::Watcher + Send + 'static>(
        root: &Path,
        filter: EventFilter,
        emit: Emit,
        mode: WatchMode,
        config: notify::Config,
    ) -> IdeResult<Inner> {
        let polled = W::kind() == WatcherKind::PollWatcher;
        let state = Arc::new(DirState {
            filter,
            mode,
            watcher: Mutex::new(None),
            watched: Mutex::default(),
            queue: Mutex::default(),
            wake: Condvar::new(),
            stop: AtomicBool::new(false),
            exhausted: Mutex::new(None),
            failed: AtomicBool::new(false),
            rewatches: Mutex::default(),
            known_files: OnceLock::new(),
        });
        let watcher = W::new(event_handler(Arc::downgrade(&state), polled), config)
            .map_err(|e| watcher_error("cannot start file watcher", e))?;
        *state.watcher.lock() = Some(Box::new(watcher));
        let deferred = if mode == WatchMode::PerDirectory {
            state.watch_tree_bounded(root, SYNC_WATCH_BUDGET)
        } else {
            state.add_watch(root);
            Vec::new()
        };
        // A partly watched tree would never report changes in the rest of it:
        // the caller polls instead. A poller has nothing to fall back to.
        if !polled && let Some(reason) = state.exhausted.lock().clone() {
            return Err(io_error(reason));
        }
        if state.watched.lock().is_empty() {
            return Err(io_error(format!("cannot watch {}", root.display())));
        }
        let thread = {
            let state = state.clone();
            std::thread::Builder::new()
                .name("openidea-fs-watch".into())
                .spawn(move || state.run(deferred, polled, &*emit))
                .map_err(|e| io_error(format!("cannot start file watcher: {e}")))?
        };
        Ok(Inner { state, thread: Some(thread) })
    }
}

impl Drop for Inner {
    fn drop(&mut self) {
        let state = &self.state;
        {
            let _queue = state.queue.lock();
            state.stop.store(true, Ordering::SeqCst);
            state.wake.notify_all();
        }
        let watcher = state.watcher.lock().take();
        drop(watcher);
        if let Some(t) = self.thread.take() {
            // The callback can drop the last `Arc<Watcher>` on this thread.
            if std::thread::current().id() != t.thread().id() {
                let _ = t.join();
            }
        }
    }
}

// Reads include our own ignore-rule loads and directory scans, so must never
// schedule another reload or resync. Writes are reported as Modify events.
fn is_change_event(event: &Event) -> bool {
    !matches!(event.kind, EventKind::Access(_))
}

fn covers_file(root: &Path, flat: bool, excludes: &SharedExcludes, path: &Path) -> bool {
    let Ok(rel) = path.strip_prefix(root) else { return false };
    !rel.as_os_str().is_empty()
        && (!flat || path.parent() == Some(root))
        && EventFilter::git_internal(rel).is_none()
        && !crate::encoding::is_atomic_temp(path)
        && !excludes.read().is_excluded(rel)
}

/// The files one watcher reports on, as [`Watcher::covers_file`] decides; it follows later
/// exclude changes.
#[derive(Clone, Debug)]
pub struct WatchScope {
    root: PathBuf,
    flat: bool,
    excludes: SharedExcludes,
}

impl WatchScope {
    pub fn covers_file(&self, path: &Path) -> bool {
        covers_file(&self.root, self.flat, &self.excludes, path)
    }
}

fn io_error(msg: String) -> IdeError {
    IdeError::new(ide_core::error::ErrorKind::Io, msg)
}

fn event_handler(state: Weak<DirState>, polled: bool) -> impl FnMut(notify::Result<Event>) + Send + 'static {
    move |event| {
        let Some(state) = state.upgrade() else { return };
        match event {
            Ok(event) if !is_change_event(&event) => {}
            Ok(event) if polled && is_dir_touch(&event) => {}
            Ok(event) => state.enqueue(event),
            Err(e) if polled => tracing::warn!("file watcher: {e}"),
            Err(e) => state.watch_failed(&e),
        }
    }
}

/// One queued change for a path. A rename without a peer stays a rename so the batch
/// resolves its existence after the quiet window, as it always did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PathChange {
    Change(Change),
    Rename,
}

/// The per-path result of one raw event, in arrival order. `merge` in the batch is
/// order-sensitive (create+remove ≠ remove+create), so a path keeps its sequence of
/// distinct changes, with repetitions collapsed. A storm repeating the same change
/// still leaves one entry per path; the order of real transitions is preserved.
#[derive(Default)]
struct QueuedChanges {
    paths: BTreeMap<PathBuf, Vec<PathChange>>,
    /// Both ends of renames, which `paths` keeps as plain creations and removals.
    renamed: Vec<PathBuf>,
    /// The OS dropped events. The event's own path is still queued (FSEvents can flag a
    /// subdirectory, kept as modified); inotify's overflow has none, so this alone keeps it.
    rescan: bool,
}

impl QueuedChanges {
    fn push(&mut self, path: PathBuf, change: PathChange) {
        let changes = self.paths.entry(path).or_default();
        if changes.last() != Some(&change) {
            changes.push(change);
        }
    }
}

/// The per-path changes one raw event contributes, classified exactly as `batch_detailed`
/// classifies it. A rename with both paths keeps from/removal and to/creation apart; one
/// without a peer is left for the batch to resolve by the path's existence.
fn queue_changes(filter: &EventFilter, event: &Event, out: &mut QueuedChanges) {
    out.rescan |= event.need_rescan();
    if matches!(event.kind, EventKind::Modify(ModifyKind::Name(_))) {
        // Git renames its own files at every command.
        let outside_git =
            |p: &&PathBuf| p.strip_prefix(&filter.root).is_ok_and(|rel| EventFilter::git_internal(rel).is_none());
        out.renamed.extend(event.paths.iter().filter(outside_git).cloned());
    }
    // `classify` drops `.git/info/exclude` as VCS noise (the index handles it), but
    // `batch_detailed` needs the event to reload repo-level ignore rules. Keep it queued;
    // classification at batch time still drops it from the reported paths.
    let mut classify = |path: &Path, change: Change| {
        if path.ends_with(".git/info/exclude") {
            out.push(path.to_path_buf(), PathChange::Change(change));
        } else {
            // `classify` applies the VCS/atomic-temp filters and merges; we only need to
            // know the resulting single change for this one event at this path.
            let mut one = BTreeMap::new();
            filter.classify(path, change, &mut one);
            for (_, merged) in one {
                out.push(path.to_path_buf(), PathChange::Change(merged));
            }
        }
    };
    // A rename without a peer keeps the same resolution the batch applies to its
    // `Modify(Name(_))` arm (created if the path exists, removed otherwise).
    let renamed = |path: &Path| {
        if path.symlink_metadata().is_ok() { Change::Created } else { Change::Removed }
    };
    match event.kind {
        EventKind::Create(_) => {
            for path in &event.paths {
                classify(path, Change::Created);
            }
        }
        EventKind::Remove(_) => {
            for path in &event.paths {
                classify(path, Change::Removed);
            }
        }
        EventKind::Modify(ModifyKind::Name(RenameMode::Both)) => {
            if let [from, to] = event.paths.as_slice() {
                classify(from, Change::Removed);
                classify(to, Change::Created);
            } else {
                // Some backends emit a `Both` rename with a missing endpoint.
                for path in &event.paths {
                    classify(path, renamed(path));
                }
            }
        }
        EventKind::Modify(ModifyKind::Name(RenameMode::From)) => {
            for path in &event.paths {
                classify(path, Change::Removed);
            }
        }
        EventKind::Modify(ModifyKind::Name(RenameMode::To)) => {
            for path in &event.paths {
                classify(path, Change::Created);
            }
        }
        EventKind::Modify(ModifyKind::Name(_)) => {
            // Defer resolution: the batch checks existence after the quiet window, so a
            // file created and removed within one window is not reported as created.
            for path in &event.paths {
                out.push(path.clone(), PathChange::Rename);
            }
        }
        EventKind::Modify(_) | EventKind::Any | EventKind::Other => {
            for path in &event.paths {
                classify(path, Change::Modified);
            }
        }
        EventKind::Access(_) => {}
    }
}

/// A directory's own mtime moving as entries come and go. Polling also reports
/// each changed entry through that directory's watch.
fn is_dir_touch(event: &notify::Event) -> bool {
    matches!(event.kind, EventKind::Modify(_)) && event.paths.iter().all(|p| p.is_dir())
}

const MAX_WATCHES_HINT: &str = "the inotify watch limit is exhausted (fs.inotify.max_user_watches); raise it, e.g. \
                                `sudo sysctl -w fs.inotify.max_user_watches=524288`";

/// `io_error` with a fix hint when Linux's inotify limits are exhausted: one
/// instance per watcher (`EMFILE`, os error 24) or one watch per directory
/// (`ENOSPC`, mapped by notify to [`ErrorKind::MaxFilesWatch`]). A bare OS
/// error sends users off to search engines otherwise (issue #788).
/// The fix hint when an OS watch limit is hit, or `None` for other errors.
fn watch_limit_hint(error: &notify::Error) -> Option<&'static str> {
    match error.kind {
        ErrorKind::MaxFilesWatch => Some(MAX_WATCHES_HINT),
        ErrorKind::Io(ref e) if cfg!(target_os = "linux") && e.raw_os_error() == Some(24) => Some(
            "the inotify instance limit is exhausted (fs.inotify.max_user_instances); raise it, e.g. \
                  `sudo sysctl -w fs.inotify.max_user_instances=1024`",
        ),
        ErrorKind::Io(ref e) if cfg!(target_os = "linux") && e.raw_os_error() == Some(28) => Some(MAX_WATCHES_HINT),
        _ => None,
    }
}

fn watcher_error(what: &str, error: notify::Error) -> IdeError {
    match watch_limit_hint(&error) {
        Some(hint) => io_error(format!("{what}: {error}; {hint}")),
        None => io_error(format!("{what}: {error}")),
    }
}

/// Events waiting for the debounce window, coalesced by path: each path keeps its distinct
/// changes in arrival order, so a storm repeating one change collapses to a single entry
/// while the batch still sees the exact sequence it would have received. Memory is bounded
/// by the number of paths and real transitions touched in the window, not by raw events.
#[derive(Default)]
struct PendingEvents {
    changes: BTreeMap<PathBuf, Vec<PathChange>>,
    renamed: HashSet<PathBuf>,
    rescan: bool,
    first: Option<Instant>,
    last: Option<Instant>,
    received: usize,
}

impl PendingEvents {
    fn is_empty(&self) -> bool {
        self.changes.is_empty() && !self.rescan
    }

    fn add(&mut self, changes: QueuedChanges, now: Instant) {
        self.first.get_or_insert(now);
        self.last = Some(now);
        self.received += 1;
        self.rescan |= changes.rescan;
        self.renamed.extend(changes.renamed);
        for (path, kinds) in changes.paths {
            let queued = self.changes.entry(path).or_default();
            for kind in kinds {
                if queued.last() != Some(&kind) {
                    queued.push(kind);
                }
            }
        }
    }

    fn deadline(&self) -> Option<Instant> {
        Some((self.last? + DEBOUNCE).min(self.first? + MAX_DELAY))
    }

    /// Rebuild the events for `batch_detailed`, in the order each path received them.
    /// `merge` is order-sensitive, so this preserves the exact transition sequence with
    /// repetitions removed. A rename is emitted as `Modify(Name(Any))` so its existence
    /// check stays in the batch, and a transient path stays a create+remove pair.
    fn into_events(self) -> Vec<Event> {
        // The batch reads the dropped-events flag off the events themselves.
        let rescan = self.rescan.then(|| Event::new(EventKind::Other).set_flag(notify::event::Flag::Rescan));
        rescan
            .into_iter()
            .chain(self.changes.into_iter().flat_map(|(path, changes)| {
                changes
                    .into_iter()
                    .flat_map(|kind| {
                        let event = match kind {
                            PathChange::Rename => Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::Any))),
                            PathChange::Change(Change::Created) => Event::new(EventKind::Create(CreateKind::File)),
                            PathChange::Change(Change::Removed) => Event::new(EventKind::Remove(RemoveKind::File)),
                            PathChange::Change(Change::Modified) => {
                                Event::new(EventKind::Modify(ModifyKind::Data(DataChange::Content)))
                            }
                            // Any kind classifies a VCS path as `Vcs` again, except a modified
                            // directory, which the batch drops as a lock-file touch.
                            PathChange::Change(Change::Vcs) => Event::new(EventKind::Create(CreateKind::Any)),
                            PathChange::Change(Change::Transient) => {
                                return vec![
                                    Event::new(EventKind::Create(CreateKind::File)).add_path(path.clone()),
                                    Event::new(EventKind::Remove(RemoveKind::File)).add_path(path.clone()),
                                ];
                            }
                        };
                        vec![event.add_path(path.clone())]
                    })
                    .collect::<Vec<_>>()
            }))
            .collect()
    }
}

/// Shared with the notify callback (weakly) and the debounce thread.
struct DirState {
    filter: EventFilter,
    mode: WatchMode,
    watcher: Mutex<Option<Box<dyn notify::Watcher + Send>>>,
    watched: Mutex<HashSet<PathBuf>>,
    queue: Mutex<PendingEvents>,
    wake: Condvar,
    stop: AtomicBool,
    /// Set when a `watch()` call reports the OS watch limit (inotify
    /// `ENOSPC`/`EMFILE`): later directories are never seen, so the tree is
    /// polled instead — surfaced via [`Watcher::unwatched_reason`]. Also set
    /// when the root watch cannot be registered again after an error.
    exhausted: Mutex<Option<String>>,
    /// The OS watcher reported an error. ReadDirectoryChangesW ends a watch on a fatal
    /// read error or a failed rearm, which would leave a one-watch tree silent.
    failed: AtomicBool,
    /// When the root watch was last registered again, within [`REWATCH_WINDOW`].
    rewatches: Mutex<Vec<Instant>>,
    known_files: OnceLock<KnownFiles>,
}

impl DirState {
    fn stopped(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }

    /// Coalesces one raw event into the pending batch. Everything `batch_detailed` does to
    /// a path (VCS metadata, atomic-save temps, `merge` of repeated changes) is applied here
    /// through `classify`, so the batch gets the same final state per path it always did.
    fn enqueue(&self, event: Event) {
        let mut changes = QueuedChanges::default();
        queue_changes(&self.filter, &event, &mut changes);
        if changes.paths.is_empty() && !changes.rescan {
            return;
        }
        self.queue.lock().add(changes, Instant::now());
        self.wake.notify_one();
    }

    /// The OS watcher reported an error: events may have been lost, and with one watch for
    /// the whole tree (recursive, flat) the watch itself may be gone. The next batch is a
    /// rescan, and the debounce thread registers the root again before emitting it.
    fn watch_failed(&self, error: &notify::Error) {
        tracing::warn!("file watcher: {error}");
        if self.mode == WatchMode::PerDirectory {
            return;
        }
        self.failed.store(true, Ordering::SeqCst);
        let changes = QueuedChanges { rescan: true, ..QueuedChanges::default() };
        self.queue.lock().add(changes, Instant::now());
        self.wake.notify_one();
    }

    /// Registers the root again after [`Self::watch_failed`]. A watch that keeps failing is
    /// reported through [`Watcher::unwatched_reason`] instead of being retried forever.
    fn rewatch_root(&self) {
        if !self.failed.swap(false, Ordering::SeqCst) || self.stopped() {
            return;
        }
        let root = &self.filter.root;
        let now = Instant::now();
        let retry = {
            let mut rewatches = self.rewatches.lock();
            rewatches.retain(|at| now.duration_since(*at) < REWATCH_WINDOW);
            let retry = rewatches.len() < MAX_REWATCHES;
            if retry {
                rewatches.push(now);
            }
            retry
        };
        if retry {
            // notify may still hold the watch (a recoverable error): replace it.
            self.remove_watch(root);
            if self.add_watch(root) {
                tracing::info!("watching {} again after a file watcher error", root.display());
                return;
            }
        }
        let mut exhausted = self.exhausted.lock();
        if exhausted.is_none() {
            *exhausted = Some(format!(
                "the file watcher stopped reporting changes in {}; reopen the project to watch it again",
                root.display()
            ));
        }
    }

    /// Debounce loop: finishes any deferred startup watches, then waits for a
    /// quiet period and processes each batch. `polled` is whether the watcher
    /// already polls.
    fn run(self: &Arc<Self>, deferred: Vec<(PathBuf, bool)>, mut polled: bool, emit: impl Fn(&FsBatch)) {
        if !deferred.is_empty() {
            self.watch_stack(deferred, false, &mut FsBatch::default(), None);
            polled = polled || self.poll_if_exhausted(|| ());
        }
        loop {
            let mut events = {
                let mut q = self.queue.lock();
                while q.is_empty() && !self.stopped() {
                    self.wake.wait(&mut q);
                }
                if self.stopped() {
                    return;
                }

                loop {
                    let deadline = q.deadline().expect("nonempty event queue");
                    let now = Instant::now();
                    if self.stopped() {
                        return;
                    }
                    if now >= deadline {
                        break;
                    }
                    let wait = deadline - now;
                    self.wake.wait_for(&mut q, wait);
                }
                std::mem::take(&mut *q)
            };
            let processing = Instant::now();
            let queue_age_ms = processing.duration_since(events.first.expect("nonempty event queue")).as_millis();
            let received = events.received;
            // One event can contribute two path changes (a `Both` rename), so the queued
            // count can exceed the raw event count; never let the log arithmetic underflow.
            let queued = events.changes.values().map(Vec::len).sum::<usize>();
            let coalesced = received.saturating_sub(queued);
            let renamed = std::mem::take(&mut events.renamed);
            let events = events.into_events();
            // Before the batch reaches consumers, so a change made while they rescan is reported.
            self.rewatch_root();
            let (mut batch, rule_dirs, folders) = self.filter.batch_with_folders(&events);
            if let Some(scope) = &mut batch.rescan {
                scope.flat = self.mode == WatchMode::Flat;
            }
            if self.mode == WatchMode::PerDirectory {
                self.update_watches(&mut batch, &rule_dirs);
                // Again once polling: a refused directory was not read, and
                // the poller won't report what is already in it.
                polled = polled || self.poll_if_exhausted(|| self.update_watches(&mut batch, &rule_dirs));
            }
            self.add_folder_files(&mut batch, folders, &renamed);
            let processing_ms = processing.elapsed().as_millis();
            let callback = Instant::now();
            if !batch.is_empty() && !self.stopped() {
                emit(&batch);
            }
            tracing::debug!(
                received,
                queued,
                coalesced,
                queue_age_ms,
                processing_ms,
                callback_ms = callback.elapsed().as_millis(),
                "file watcher batch"
            );
        }
    }

    /// Follows directory creation / removal and ignore-rule changes.
    fn update_watches(&self, batch: &mut FsBatch, rule_dirs: &[PathBuf]) {
        let mut discovered = FsBatch::default();
        for path in &batch.created {
            if path.symlink_metadata().is_ok_and(|m| m.is_dir()) {
                self.watch_tree(path, true, &mut discovered);
            }
        }
        // Renames / atomic replaces of directories surface as `modified`.
        for path in &batch.modified {
            if !self.watched.lock().contains(path) && path.symlink_metadata().is_ok_and(|m| m.is_dir()) {
                self.watch_tree(path, true, &mut discovered);
            }
        }
        // Ignored directories still need watches and scans for files that arrived before registration.
        for path in &batch.ignored {
            match path.symlink_metadata() {
                Ok(meta) if meta.is_dir() => {
                    if !self.watched.lock().contains(path) {
                        self.watch_tree(path, true, &mut discovered);
                    }
                }
                Err(_) if self.watched.lock().contains(path) => {
                    self.unwatch_tree(path);
                }
                _ => {}
            }
        }
        // VCS metadata directories (`.git`, `.git/worktrees/<name>`) need
        // watches too: a worktree registered in the main gitdir writes its
        // entry below `.git/worktrees`, and the events in a gitdir created
        // during this batch would otherwise never be seen.
        for path in &batch.vcs {
            if !self.watched.lock().contains(path) && path.symlink_metadata().is_ok_and(|m| m.is_dir()) {
                self.filter.gitignore.invalidate_tree(path);
                self.watch_tree(path, false, &mut discovered);
            }
        }
        self.unwatch_trees(&batch.removed);
        for dir in rule_dirs {
            self.resync(dir);
        }
        Self::add_discovered(batch, discovered);
    }

    /// The OS reports a folder that was renamed, moved or replaced without its files. Adds the ones
    /// that arrived (a watch per directory has listed them, see `update_watches`) and the ones that
    /// are gone. Both or neither: with one side alone, a renamed file would vanish or show up twice.
    fn add_folder_files(&self, batch: &mut FsBatch, mut folders: Vec<PathBuf>, renamed: &HashSet<PathBuf>) {
        let Some(known_files) = self.known_files.get().filter(|_| self.mode != WatchMode::Flat) else { return };
        if self.mode == WatchMode::Recursive {
            // The list is sorted: what is below a folder directly follows it. A folder with something
            // listed below it was reported file by file (`git checkout`), unless it was renamed.
            let alone = |dir: &PathBuf| {
                let next = batch.created.get(batch.created.partition_point(|p| p <= dir));
                renamed.contains(dir) || !next.is_some_and(|p| p.starts_with(dir))
            };
            // Or something was written into it right after it arrived: then the rest is not listed.
            let listed =
                |path: &PathBuf| [&batch.created, &batch.ignored].iter().any(|l| l.binary_search(path).is_ok());
            let complete = |dir: &Path| {
                std::fs::read_dir(dir).is_ok_and(|entries| entries.flatten().all(|entry| listed(&entry.path())))
            };
            // Only the topmost is read, not every folder of a checkout.
            let mut top: Option<PathBuf> = None;
            folders.retain(|dir| {
                let nested = top.as_ref().is_some_and(|top| dir.starts_with(top));
                if !nested {
                    top = Some(dir.clone());
                }
                alone(dir) || (!nested && !complete(dir))
            });
            // A rename that only changes case leaves both names reachable where case doesn't count.
            let respelled: Vec<PathBuf> = folders
                .iter()
                .filter_map(|dir| ide_core::canonicalize(dir).ok().filter(|on_disk| on_disk != dir))
                .collect();
            if !respelled.is_empty() {
                folders.retain(|dir| ide_core::canonicalize(dir).is_ok_and(|on_disk| !respelled.contains(&on_disk)));
            }
        } else {
            folders.clear();
        }
        // Whatever may have been a folder: only the index can tell. One that took the place of
        // another lacks some of its files, and Windows reports a folder moved elsewhere as removed.
        let moved_away = batch.removed.iter().filter(|_| cfg!(windows));
        let left: Vec<PathBuf> = renamed.iter().chain(&folders).chain(moved_away).cloned().collect();
        if left.is_empty() {
            return;
        }
        let Some(mut gone) = known_files(&left, FOLDER_FILE_LIMIT) else { return };
        let Some(mut arrived) = self.list_below(&folders) else { return };
        // Back since the batch looked for it: its own event follows.
        let reported = [&batch.removed, &batch.created, &batch.modified];
        arrived.created.retain(|path| reported.iter().all(|list| list.binary_search(path).is_err()));
        arrived.ignored.retain(|path| batch.ignored.binary_search(path).is_err());
        let mut with_folder = [&arrived.created[..], &arrived.ignored].concat();
        Self::add_discovered(batch, arrived);
        // Listeners close editors: only what the disk confirms.
        gone.retain(|path| {
            use std::io::ErrorKind::{NotADirectory, NotFound};
            let missing = |e: std::io::Error| matches!(e.kind(), NotFound | NotADirectory);
            batch.removed.binary_search(path).is_err() && path.symlink_metadata().is_err_and(missing)
        });
        if !gone.is_empty() {
            with_folder.extend_from_slice(&gone);
            batch.removed.append(&mut gone);
            batch.removed.sort();
        }
        with_folder.sort();
        batch.with_folder = with_folder;
    }

    /// What is below `folders`, without the contents of ignored and excluded folders;
    /// `None` past [`FOLDER_FILE_LIMIT`].
    fn list_below(&self, folders: &[PathBuf]) -> Option<FsBatch> {
        let mut found = FsBatch::default();
        // A folder that replaced another still has the rules of the old one cached.
        self.filter.gitignore.invalidate_trees(folders.iter().map(PathBuf::as_path));
        let mut stack: Vec<PathBuf> =
            Subtrees::new(folders.iter().map(PathBuf::as_path)).iter().map(Path::to_path_buf).collect();
        while let Some(dir) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            for entry in entries.flatten() {
                if found.created.len() + found.ignored.len() >= FOLDER_FILE_LIMIT || self.stopped() {
                    return None;
                }
                let path = entry.path();
                let is_dir = entry.file_type().is_ok_and(|t| t.is_dir());
                let listed = found.created.len();
                self.filter.report_discovered(&path, is_dir, &mut found);
                if is_dir && found.created.len() > listed {
                    stack.push(path);
                }
            }
        }
        Some(found)
    }

    /// Merges what a scan found into the batch.
    fn add_discovered(batch: &mut FsBatch, mut discovered: FsBatch) {
        if !discovered.created.is_empty() {
            let known: HashSet<&PathBuf> = batch.created.iter().chain(&batch.modified).collect();
            let fresh = discovered.created.into_iter().filter(|p| !known.contains(p)).collect::<Vec<_>>();
            batch.created.extend(fresh);
            batch.created.sort();
            batch.created.dedup();
        }
        if !discovered.ignored.is_empty() {
            batch.ignored.extend(discovered.ignored);
            batch.ignored.sort();
            batch.ignored.dedup();
        }
        if !discovered.ignored_changes.created.is_empty() {
            let ignored = &mut batch.ignored_changes;
            let known: HashSet<_> = [
                &batch.created,
                &batch.modified,
                &batch.removed,
                &batch.generated.created,
                &batch.generated.modified,
                &batch.generated.removed,
                &ignored.created,
                &ignored.modified,
                &ignored.removed,
            ]
            .into_iter()
            .flatten()
            .collect();
            // Keep an OS transition when the scan finds the same path.
            discovered.ignored_changes.created.retain(|path| !known.contains(path));
            ignored.created.extend(discovered.ignored_changes.created);
            ignored.created.sort();
            ignored.created.dedup();
        }
    }

    fn add_watch(&self, dir: &Path) -> bool {
        if self.watched.lock().contains(dir) {
            return true;
        }
        let mut guard = self.watcher.lock();
        let Some(w) = guard.as_mut() else { return false };
        let recursive =
            if self.mode == WatchMode::Recursive { RecursiveMode::Recursive } else { RecursiveMode::NonRecursive };
        match w.watch(dir, recursive) {
            Ok(()) => {
                self.watched.lock().insert(dir.to_path_buf());
                true
            }
            Err(e) => {
                if let Some(hint) = watch_limit_hint(&e) {
                    tracing::warn!("cannot watch {}: {e}", dir.display());
                    // Recorded, not delivered: the watch may fail after start,
                    // on the debounce thread — the UI picks it up via
                    // `unwatched_reason()`.
                    *self.exhausted.lock() = Some(format!("cannot watch {}: {e}; {hint}", dir.display()));
                } else {
                    tracing::debug!("cannot watch {}: {e}", dir.display());
                }
                false
            }
        }
    }

    /// Once the OS refused a watch for its limit, the directories left without
    /// one would never report changes: polls the whole tree instead, running
    /// `rewatch` before the rest of the tree. Returns whether the limit was
    /// hit, so the caller stops asking.
    fn poll_if_exhausted(self: &Arc<Self>, rewatch: impl FnOnce()) -> bool {
        let Some(reason) = self.exhausted.lock().clone() else { return false };
        let config = notify::Config::default().with_poll_interval(POLL_INTERVAL);
        let poller = match PollWatcher::new(event_handler(Arc::downgrade(self), true), config) {
            Ok(poller) => poller,
            Err(e) => {
                tracing::warn!("{reason}; cannot poll for changes instead: {e}");
                return true;
            }
        };
        // The OS watcher keeps reporting until the poller has seen the whole
        // tree: a change in between would be neither reported nor polled.
        let _os_watcher = {
            let mut watcher = self.watcher.lock();
            // `None` once the watcher is being dropped.
            if watcher.is_none() {
                return true;
            }
            self.watched.lock().clear();
            watcher.replace(Box::new(poller))
        };
        tracing::warn!("{reason}; polling {} for changes instead", self.filter.root.display());
        rewatch();
        self.watch_tree(&self.filter.root, false, &mut FsBatch::default());
        true
    }

    fn remove_watch(&self, dir: &Path) {
        if self.watched.lock().remove(dir)
            && let Some(w) = self.watcher.lock().as_mut()
        {
            // Fails harmlessly when the OS already dropped the watch.
            let _ = w.unwatch(dir);
        }
    }

    /// Watches `dir` and every watchable directory below it. With `report`,
    /// files and directories found inside (created before the watch was in
    /// place) are appended to `found`.
    fn watch_tree(&self, dir: &Path, report: bool, found: &mut FsBatch) {
        self.watch_stack(vec![(dir.to_path_buf(), false)], report, found, None);
    }

    /// Watches up to `budget` directories synchronously and returns any
    /// remaining `(dir, parent_verified)` entries for background registration.
    fn watch_tree_bounded(&self, dir: &Path, budget: usize) -> Vec<(PathBuf, bool)> {
        self.watch_stack(vec![(dir.to_path_buf(), false)], false, &mut FsBatch::default(), Some(budget))
    }

    fn watch_stack(
        &self,
        mut stack: Vec<(PathBuf, bool)>,
        report: bool,
        found: &mut FsBatch,
        budget: Option<usize>,
    ) -> Vec<(PathBuf, bool)> {
        let mut watched_now = 0;
        while let Some((dir, parent_ok)) = stack.pop() {
            if self.stopped() {
                break;
            }
            let should_watch =
                if parent_ok { self.filter.should_watch_child_dir(&dir) } else { self.filter.should_watch_dir(&dir) };
            if !should_watch || !self.add_watch(&dir) {
                continue;
            }
            watched_now += 1;
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            for entry in entries.flatten() {
                let path = entry.path();
                let is_dir = entry.file_type().is_ok_and(|t| t.is_dir());
                if report {
                    self.filter.report_discovered(&path, is_dir, found);
                }
                if is_dir {
                    stack.push((path, true));
                }
            }
            if budget.is_some_and(|max| watched_now >= max) {
                break;
            }
        }
        stack
    }

    fn unwatch_tree(&self, dir: &Path) {
        let under: Vec<PathBuf> = self.watched.lock().iter().filter(|p| p.starts_with(dir)).cloned().collect();
        for p in under {
            self.remove_watch(&p);
        }
    }

    /// [`Self::unwatch_tree`] for every path in `removed`, in one pass over the watches.
    fn unwatch_trees(&self, removed: &[PathBuf]) {
        if removed.is_empty() {
            return;
        }
        let mut sorted: Vec<&Path> = removed.iter().map(PathBuf::as_path).collect();
        sorted.sort_unstable();
        // `Path` orders by component, so a path's descendants sort directly after it: dropping
        // paths below the previous root leaves disjoint roots, and the only root that can hold
        // a watch is the last one sorting at or before it.
        let mut roots: Vec<&Path> = Vec::new();
        for path in sorted {
            if roots.last().is_none_or(|root| !path.starts_with(root)) {
                roots.push(path);
            }
        }
        let under: Vec<PathBuf> = self
            .watched
            .lock()
            .iter()
            .filter(|watch| {
                #[cfg(test)]
                tests::ROOT_LOOKUPS.with(|n| n.set(n.get() + 1));
                // A single root needs only the prefix check.
                let i = if roots.len() == 1 { 1 } else { roots.partition_point(|root| *root <= watch.as_path()) };
                i > 0 && watch.starts_with(roots[i - 1])
            })
            .cloned()
            .collect();
        for p in under {
            self.remove_watch(&p);
        }
    }

    /// Re-applies ignore rules below `dir` after a `.gitignore` changed.
    fn resync(&self, dir: &Path) {
        let under: Vec<PathBuf> = self.watched.lock().iter().filter(|p| p.starts_with(dir)).cloned().collect();
        for p in under {
            if p.as_path() != dir && !self.filter.should_watch_dir(&p) {
                self.unwatch_tree(&p);
            }
        }
        self.watch_tree(dir, false, &mut FsBatch::default());
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Change {
    Created,
    Modified,
    Removed,
    /// Created and removed again within the batch.
    Transient,
    /// VCS metadata (`.git/HEAD`, …): always reported as modified.
    Vcs,
}

impl crate::PathChanges {
    fn push_change(&mut self, change: Change, path: PathBuf) {
        match change {
            Change::Created => self.created.push(path),
            Change::Removed => self.removed.push(path),
            _ => self.modified.push(path),
        }
    }
}

fn merge(prev: Option<Change>, next: Change) -> Change {
    use Change::*;
    match (prev, next) {
        (None, n) => n,
        (Some(Vcs), _) | (_, Vcs) => Vcs,
        // FSEvents reports a deleted file's history as create, remove, then modify: a
        // modify can't bring back a path that went away, only a create can.
        (Some(Transient), Modified) => Transient,
        (Some(Created | Transient), Modified | Created) => Created,
        (Some(Created | Transient), Removed) => Transient,
        (Some(Removed), Created | Modified) => Modified,
        (Some(Modified), Created | Modified) => Modified,
        (Some(_), Removed) => Removed,
        (Some(p), Transient) => p,
    }
}

#[derive(Clone)]
pub(crate) struct EventFilter {
    root: PathBuf,
    excludes: SharedExcludes,
    gitignore: Arc<GitignoreStack>,
}

impl EventFilter {
    pub fn new(root: PathBuf, excludes: &[String]) -> Self {
        Self {
            gitignore: Arc::new(GitignoreStack::new(&root)),
            excludes: Arc::new(RwLock::new(ExcludeMatcher::new(excludes))),
            root,
        }
    }

    /// Relative to `.git/worktrees`: the first component is the worktree ID. Like the main
    /// gitdir, a linked worktree's gitdir only reports the files that describe its state; the
    /// rest is Git's (and our own) scratch space. Even read-only queries write there
    /// (fsmonitor cookies, temporary indexes, reflogs), and reporting those would schedule
    /// another query.
    fn worktree_metadata(parts: &[&OsStr]) -> bool {
        match parts {
            [] | [_] => true,
            [_, name] => matches!(
                name.to_str(),
                Some("HEAD" | "index" | "config.worktree" | "gitdir" | "commondir" | "locked" | "refs")
            ),
            [_, first, ..] => *first == "refs",
        }
    }

    /// Directories below `.git/worktrees` that need a watch: the worktree entries and their refs.
    fn watch_worktree_dir(parts: &[&OsStr]) -> bool {
        matches!(parts, [] | [_]) || matches!(parts, [_, first, ..] if *first == "refs")
    }

    /// `Some(true)` for interesting VCS metadata, `Some(false)` for other `.git`
    /// internals, `None` outside `.git`.
    fn git_internal(rel: &Path) -> Option<bool> {
        let comps: Vec<&OsStr> = rel
            .components()
            .filter_map(|c| match c {
                Component::Normal(s) => Some(s),
                _ => None,
            })
            .collect();
        let idx = comps.iter().position(|c| *c == ".git")?;
        let rest = &comps[idx + 1..];
        Some(match rest {
            // `refs` and `worktrees` are directories whose creation is itself a
            // registration event (`git init`, the first `git worktree add`);
            // they must surface even though the depth below them is handled
            // separately.
            [one] => matches!(
                one.to_str(),
                Some("HEAD" | "index" | "config" | "config.worktree" | "packed-refs" | "refs" | "worktrees" | "info")
            ),
            [first, parts @ ..] => {
                let metadata = *first == "refs"
                    // Linked-worktree gitdirs: a worktree added or removed below
                    // the project writes its HEAD here.
                    || (*first == "worktrees" && Self::worktree_metadata(parts));
                metadata && !rest.last().is_some_and(|l| l.to_string_lossy().ends_with(".lock"))
            }
            // The `.git` path itself: a linked worktree's `.git` is a plain
            // file (gitfile), and it is the only marker a new worktree writes
            // inside its own directory.
            [] => true,
        })
    }

    /// Whether a directory deserves its own watch in per-directory mode: not
    /// explicitly excluded; inside `.git` only metadata needed by VCS and
    /// repository-level ignore rules is watched.
    pub fn should_watch_dir(&self, dir: &Path) -> bool {
        self.should_watch_dir_inner(dir, false)
    }

    /// Fast path when `dir`'s parent directory is already known to be watchable.
    fn should_watch_child_dir(&self, dir: &Path) -> bool {
        self.should_watch_dir_inner(dir, true)
    }

    fn should_watch_dir_inner(&self, dir: &Path, parent_ok: bool) -> bool {
        let Ok(rel) = dir.strip_prefix(&self.root) else { return false };
        if rel.as_os_str().is_empty() {
            return true;
        }
        let comps: Vec<_> = rel.components().collect();
        if let Some(i) = comps.iter().position(|c| c.as_os_str() == ".git") {
            let rest: Vec<_> = comps[i + 1..].iter().map(|c| c.as_os_str()).collect();
            return match rest.as_slice() {
                [] => true,
                [first, ..] if *first == "refs" => true,
                [first, parts @ ..] if *first == "worktrees" => Self::watch_worktree_dir(parts),
                [only] => *only == "info",
                _ => false,
            };
        }
        if parent_ok { !self.excludes.read().is_match(rel) } else { !self.excludes.read().is_excluded(rel) }
    }

    /// Report arrivals that predate their watches, including ignored files for language servers.
    fn report_discovered(&self, path: &Path, is_dir: bool, found: &mut FsBatch) {
        let Ok(rel) = path.strip_prefix(&self.root) else { return };
        if Self::git_internal(rel).is_some()
            || self.excludes.read().is_excluded(rel)
            || crate::encoding::is_atomic_temp(path)
        {
            return;
        }
        if self.gitignore.is_ignored(path, is_dir) {
            found.ignored.push(path.to_path_buf());
            if !is_dir {
                found.ignored_changes.created.push(path.to_path_buf());
            }
        } else {
            found.created.push(path.to_path_buf());
        }
    }

    fn classify(&self, path: &Path, change: Change, out: &mut BTreeMap<PathBuf, Change>) {
        let rel = match path.strip_prefix(&self.root) {
            Ok(rel) if rel.as_os_str().is_empty() => return,
            Ok(rel) => Some(rel),
            Err(_) => None,
        };
        let change = match rel.and_then(Self::git_internal) {
            // Windows also reports a directory modification when Git creates or removes a lock.
            // The entries carry the actual changes, including edits to a linked worktree's gitfile.
            Some(true) if change == Change::Modified && path.is_dir() => return,
            Some(true) => Change::Vcs,
            Some(false) => return,
            None if crate::encoding::is_atomic_temp(path) => return,
            None => change,
        };
        let entry = out.get(path).copied();
        out.insert(path.to_path_buf(), merge(entry, change));
    }

    #[cfg(test)]
    pub fn batch(&self, events: &[Event]) -> FsBatch {
        self.batch_detailed(events).0
    }

    #[cfg(test)]
    pub fn batch_detailed(&self, events: &[Event]) -> (FsBatch, Vec<PathBuf>) {
        let (batch, rule_dirs, _) = self.batch_with_folders(events);
        (batch, rule_dirs)
    }

    /// The coalesced, filtered batch, the directories whose ignore rules
    /// changed (their cached matchers have been rebuilt already), and the created
    /// or replaced folders, sorted, that are neither ignored nor excluded.
    fn batch_with_folders(&self, events: &[Event]) -> (FsBatch, Vec<PathBuf>, Vec<PathBuf>) {
        let events = events.iter().filter(|event| is_change_event(event));
        let mut changes: BTreeMap<PathBuf, Change> = BTreeMap::new();
        for ev in events.clone() {
            let paths = &ev.paths;
            match ev.kind {
                EventKind::Access(_) => {}
                EventKind::Create(_) => paths.iter().for_each(|p| self.classify(p, Change::Created, &mut changes)),
                EventKind::Remove(_) => paths.iter().for_each(|p| self.classify(p, Change::Removed, &mut changes)),
                EventKind::Modify(ModifyKind::Name(mode)) => match (mode, paths.as_slice()) {
                    (RenameMode::Both, [from, to]) => {
                        self.classify(from, Change::Removed, &mut changes);
                        self.classify(to, Change::Created, &mut changes);
                    }
                    (RenameMode::From, _) => paths.iter().for_each(|p| self.classify(p, Change::Removed, &mut changes)),
                    (RenameMode::To, _) => paths.iter().for_each(|p| self.classify(p, Change::Created, &mut changes)),
                    _ => {
                        for p in paths {
                            let c = if p.symlink_metadata().is_ok() { Change::Created } else { Change::Removed };
                            self.classify(p, c, &mut changes);
                        }
                    }
                },
                // A folder's own mtime moving as entries come and go (Windows reports it with every
                // entry added or removed; polling skips it the same way, see `is_dir_touch`): the
                // entries carry the change. Reported, it reads as an edit of the folder to every
                // listener, for each session file or log a running app writes into ignored storage.
                EventKind::Modify(_) => {
                    paths.iter().filter(|p| !p.is_dir()).for_each(|p| self.classify(p, Change::Modified, &mut changes))
                }
                EventKind::Any | EventKind::Other => {
                    paths.iter().for_each(|p| self.classify(p, Change::Modified, &mut changes))
                }
            }
        }

        // Rebuild ignore rules first, so files in the same batch are filtered
        // by the new rules regardless of path order.
        let mut rule_dirs: BTreeSet<PathBuf> = BTreeSet::new();
        let rule_events = events
            .clone()
            .filter(|e| matches!(e.kind, EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_)));
        for path in rule_events.clone().flat_map(|e| &e.paths) {
            let name = path.file_name().and_then(|n| n.to_str());
            if matches!(name, Some(".gitignore" | ".ignore"))
                && let Some(dir) = path.parent()
            {
                self.gitignore.invalidate(dir);
                rule_dirs.insert(dir.to_path_buf());
            }
        }
        if rule_events.flat_map(|e| &e.paths).any(|p| p.ends_with(".git/info/exclude")) {
            self.gitignore.reload_repo_level();
            rule_dirs.insert(self.root.clone());
        }
        // A directory that appeared or vanished takes its cached rules with it. One call for the
        // whole batch: the caches are walked once, not once per created or removed path.
        self.gitignore.invalidate_trees(
            changes.iter().filter(|(_, c)| !matches!(c, Change::Modified | Change::Vcs)).map(|(p, _)| p.as_path()),
        );

        let mut batch = FsBatch::default();
        let mut excluded_dirs = BTreeSet::new();
        let mut folders = Vec::new();
        for (path, change) in changes {
            if change == Change::Vcs {
                batch.vcs.push(path);
                continue;
            }
            let meta = path.symlink_metadata().ok();
            let exists = meta.is_some();
            let change = match (change, exists) {
                (Change::Created, false) => continue,
                // FSEvents coalesces history into one event with both "created" and
                // "removed" flags, so a transient path may well be a real deletion of
                // something the consumer knows; reporting an unknown path as removed
                // is harmless, missing a deletion is not.
                (Change::Transient, false) => Change::Removed,
                (Change::Transient, true) => Change::Created,
                (Change::Modified, false) => Change::Removed,
                (Change::Removed, true) => Change::Modified,
                (c, _) => c,
            };
            if let Ok(rel) = path.strip_prefix(&self.root) {
                let is_dir = meta.as_ref().is_some_and(|m| m.is_dir());
                let excluded = self.excludes.read().is_excluded(rel);
                let ignored = !excluded && self.gitignore.is_ignored(&path, is_dir || change == Change::Removed);
                // Directories that match an exclude / gitignore rule themselves
                // still report their own create / remove / modify — the tree
                // needs to see `target/` or `node_modules/` appear (marked
                // excluded/ignored) instead of silently swallowing the events
                // `client install` produces.
                // A removed path has no metadata to tell file from directory;
                // let it through on the off chance it is the excluded directory
                // itself — reporting one extra file removal is harmless.
                let self_excluded = (is_dir || change == Change::Removed)
                    && (self.excludes.read().is_match(rel) || self.gitignore.is_ignored_self(&path, true));
                if !self_excluded && (excluded || ignored) {
                    // Only a file appearing or going changes what the folder lists.
                    if change != Change::Modified {
                        excluded_dirs.extend(path.parent().map(Path::to_path_buf));
                    }
                    let generated = !is_dir && crate::is_generated_source(rel);
                    if generated {
                        batch.generated.push_change(change, path.clone());
                    }
                    if ignored {
                        // Generated files already have a transition. Deleted entries lack metadata.
                        if !is_dir && !generated {
                            batch.ignored_changes.push_change(change, path.clone());
                        }
                        batch.ignored.push(path);
                    }
                    continue;
                }
                if ignored {
                    // Also report the directory itself for subtree arrivals/removals.
                    if change == Change::Removed {
                        batch.ignored_changes.push_change(change, path.clone());
                    }
                    batch.ignored.push(path.clone());
                }
                if is_dir && !ignored && !excluded {
                    folders.push(path.clone());
                }
            }
            match change {
                Change::Created => batch.created.push(path),
                Change::Removed => batch.removed.push(path),
                _ => batch.modified.push(path),
            }
        }
        batch.excluded_dirs = excluded_dirs.into_iter().collect();
        batch.ignore_rules = rule_dirs.into_iter().collect();
        batch.rescan = events.clone().any(Event::need_rescan).then(|| WatchScope {
            root: self.root.clone(),
            flat: false,
            excludes: self.excludes.clone(),
        });
        let rule_dirs = batch.ignore_rules.clone();
        (batch, rule_dirs, folders)
    }
}

#[cfg(test)]
#[path = "watch_pipeline_tests.rs"]
mod pipeline_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{AccessKind, AccessMode, CreateKind, DataChange, MetadataKind, RemoveKind};

    fn ev(kind: EventKind, paths: Vec<PathBuf>) -> Event {
        Event { kind, paths, attrs: Default::default() }
    }

    fn push_event(pending: &mut PendingEvents, filter: &EventFilter, event: &Event) {
        let mut changes = QueuedChanges::default();
        queue_changes(filter, event, &mut changes);
        pending.add(changes, Instant::now());
    }

    /// Evidence for the bounded queue (issue #3936): 100,000 notifications over 1,000
    /// distinct paths, measured before (one raw event each) and after (one change per path).
    /// `cargo test -p ide-vfs --release --lib -- --ignored --nocapture storm_coalescing_numbers`
    #[test]
    #[ignore = "prints queued entries for a storm; see issue #3936"]
    fn storm_coalescing_numbers() {
        let root = PathBuf::from("/proj");
        let filter = EventFilter::new(root.clone(), &[]);
        let mut pending = PendingEvents::default();
        for i in 0..100_000 {
            let event = ev(
                EventKind::Modify(ModifyKind::Data(DataChange::Content)),
                vec![root.join(format!("src/{}.zig", i % 1_000))],
            );
            push_event(&mut pending, &filter, &event);
        }
        let queued = pending.changes.values().map(Vec::len).sum::<usize>();
        // One entry per path: a repeat of the same change never grows the queue.
        assert_eq!(queued, 1_000);
        println!("100,000 raw events over 1,000 paths -> {queued} queued changes (lossless final states)");
    }

    #[test]
    fn pending_modifications_keep_the_original_debounce_window() {
        let start = Instant::now();
        // ReadDirectoryChangesW reports ordinary Windows writes as Modify(Any).
        let mut pending = PendingEvents::default();
        assert_eq!(pending.deadline(), None);
        for n in 0..10_000 {
            let mut changes = QueuedChanges::default();
            changes.push("file.rs".into(), PathChange::Change(Change::Modified));
            pending.add(changes, start + Duration::from_micros(n * 95));
        }
        assert_eq!(pending.received, 10_000);
        assert_eq!(pending.changes.len(), 1);
        assert_eq!(pending.first, Some(start));
        assert_eq!(pending.last, Some(start + Duration::from_micros(9_999 * 95)));
        assert_eq!(pending.deadline(), Some(start + MAX_DELAY));
        let drained = std::mem::take(&mut pending);
        assert_eq!(drained.into_events().len(), 1);
        assert!(pending.is_empty());
        assert_eq!(pending.deadline(), None);
        let mut changes = QueuedChanges::default();
        changes.push("file.rs".into(), PathChange::Change(Change::Modified));
        pending.add(changes, start + MAX_DELAY);
        assert_eq!(pending.received, 1);
        assert_eq!(pending.deadline(), Some(start + MAX_DELAY + DEBOUNCE));
    }

    #[test]
    fn pending_coalesces_a_storm_into_one_change_per_path() {
        let root = PathBuf::from("/proj");
        let filter = EventFilter::new(root.clone(), &[]);
        let mut pending = PendingEvents::default();
        // create → modify → modify → remove resolves to the final state of the path;
        // the event stream is lossless for every consumer that sees that final state.
        for kind in [
            EventKind::Create(CreateKind::File),
            EventKind::Modify(ModifyKind::Data(DataChange::Content)),
            EventKind::Modify(ModifyKind::Data(DataChange::Content)),
        ] {
            push_event(&mut pending, &filter, &ev(kind, vec![root.join("a.zig")]));
        }
        assert_eq!(
            pending.changes[&root.join("a.zig")],
            vec![PathChange::Change(Change::Created), PathChange::Change(Change::Modified)]
        );
        push_event(&mut pending, &filter, &ev(EventKind::Remove(RemoveKind::File), vec![root.join("a.zig")]));
        assert_eq!(
            pending.changes[&root.join("a.zig")],
            vec![
                PathChange::Change(Change::Created),
                PathChange::Change(Change::Modified),
                PathChange::Change(Change::Removed)
            ]
        );
        push_event(&mut pending, &filter, &ev(EventKind::Create(CreateKind::File), vec![root.join("b.zig")]));
        assert_eq!(pending.changes.len(), 2);
        assert_eq!(pending.received, 5);
    }

    #[test]
    fn pending_keeps_different_spellings_of_the_same_path() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir(root.join("src")).unwrap();
        std::fs::write(root.join("src/a.rs"), "x").unwrap();
        let paths = [root.join("src/a.rs"), root.join("src/./a.rs"), root.join("src//a.rs")];
        assert_eq!(paths[0], paths[1]);
        assert_ne!(paths[0].as_os_str(), paths[1].as_os_str());
        let events: Vec<_> =
            paths.into_iter().map(|path| Event::new(EventKind::Modify(ModifyKind::Any)).add_path(path)).collect();
        let filter = EventFilter::new(root.clone(), &[]);
        let mut pending = PendingEvents::default();
        for event in &events {
            let mut changes = QueuedChanges::default();
            queue_changes(&filter, event, &mut changes);
            pending.add(changes, Instant::now());
        }
        // Path equality merges the spellings; one final state is all any consumer can see.
        assert_eq!(pending.changes.len(), 1);
        assert_same_batch(&filter.batch(&events), &EventFilter::new(root, &[]).batch(&pending.into_events()));
    }

    fn assert_same_batch(left: &FsBatch, right: &FsBatch) {
        assert_eq!(left.created, right.created);
        assert_eq!(left.modified, right.modified);
        assert_eq!(left.removed, right.removed);
        assert_eq!(left.vcs, right.vcs);
        assert_eq!(left.excluded_dirs, right.excluded_dirs);
        assert_eq!(left.ignored, right.ignored);
        assert_eq!(left.ignore_rules, right.ignore_rules);
        assert_eq!(left.rescan.is_some(), right.rescan.is_some());
    }

    #[test]
    fn pending_compaction_matches_uncompressed_change_sequences() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir(root.join(".git")).unwrap();
        std::fs::create_dir(root.join("excluded")).unwrap();
        std::fs::write(root.join(".gitignore"), "*.ignored\n").unwrap();
        let excludes = vec!["excluded".to_owned()];
        let kinds = [
            EventKind::Create(CreateKind::File),
            EventKind::Remove(RemoveKind::File),
            EventKind::Modify(ModifyKind::Any),
            EventKind::Modify(ModifyKind::Data(DataChange::Content)),
            EventKind::Modify(ModifyKind::Metadata(MetadataKind::WriteTime)),
            EventKind::Modify(ModifyKind::Name(RenameMode::From)),
            EventKind::Modify(ModifyKind::Name(RenameMode::To)),
            // The macOS FSEvents rename (no peer), and whole-event kinds the batch handles.
            EventKind::Modify(ModifyKind::Name(RenameMode::Any)),
            EventKind::Modify(ModifyKind::Name(RenameMode::Other)),
            EventKind::Any,
            EventKind::Other,
            // A `Both` rename missing its second endpoint (some inotify backends).
            EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
        ];
        // All three-event histories, with both present and absent final state.
        for rel in ["source.rs", "file.ignored", "excluded/source.rs", ".git/HEAD"] {
            let path = root.join(rel);
            for exists in [false, true] {
                if exists {
                    std::fs::write(&path, "x").unwrap();
                }
                for code in 0..kinds.len().pow(3) {
                    let mut code = code;
                    let mut events = Vec::new();
                    let mut pending = PendingEvents::default();
                    let filter = EventFilter::new(root.clone(), &excludes);
                    for _ in 0..3 {
                        let event = ev(kinds[code % kinds.len()], vec![path.clone()]);
                        code /= kinds.len();
                        // Each event is repeated to exercise coalescing after transitions.
                        for _ in 0..2 {
                            events.push(event.clone());
                            push_event(&mut pending, &filter, &event);
                        }
                    }
                    let plain = EventFilter::new(root.clone(), &excludes).batch(&events);
                    let compact = EventFilter::new(root.clone(), &excludes).batch(&pending.into_events());
                    assert_same_batch(&plain, &compact);
                }
            }
        }
    }

    #[test]
    fn pending_compaction_keeps_rule_reload_and_rename_endpoints() {
        let excludes = vec!["excluded".to_owned()];
        for rule in [".gitignore", ".ignore", ".git/info/exclude"] {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            std::fs::create_dir_all(root.join(".git/info")).unwrap();
            std::fs::create_dir(root.join("excluded")).unwrap();
            std::fs::write(root.join(rule), "").unwrap();
            std::fs::write(root.join("file.ignored"), "x").unwrap();
            let plain = EventFilter::new(root.clone(), &excludes);
            let compact = EventFilter::new(root.clone(), &excludes);
            let touch = ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), vec![root.join("file.ignored")]);
            for filter in [&plain, &compact] {
                assert_eq!(filter.batch(std::slice::from_ref(&touch)).modified, vec![root.join("file.ignored")]);
            }
            std::fs::write(root.join(rule), "*.ignored\n").unwrap();
            let mut events = Vec::new();
            for path in ["file.ignored", rule] {
                let event = ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), vec![root.join(path)]);
                events.extend([event.clone(), event]);
            }
            events.push(ev(
                EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
                vec![root.join("excluded/old.rs"), root.join("new.rs")],
            ));
            std::fs::write(root.join("new.rs"), "x").unwrap();
            let mut pending = PendingEvents::default();
            for event in &events {
                push_event(&mut pending, &plain, event);
            }
            let expected = plain.batch(&events);
            assert_eq!(expected.ignore_rules, vec![root.clone()]);
            assert_eq!(expected.ignored, vec![root.join("file.ignored")]);
            assert!(!expected.modified.contains(&root.join("file.ignored")));
            assert_same_batch(&expected, &compact.batch(&pending.into_events()));
        }
    }

    /// How FSEvents reports events it dropped ("rescan: user dropped").
    fn dropped(root: &Path) -> Event {
        Event::new(EventKind::Other).add_path(root.to_path_buf()).set_flag(notify::event::Flag::Rescan)
    }

    #[test]
    fn dropped_events_still_reach_the_consumer() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let filter = EventFilter::new(root.clone(), &[]);
        let batch = filter.batch(&[dropped(&root)]);
        assert!(!batch.is_empty(), "nothing would re-read the files whose events were dropped");
        let scope = batch.rescan.expect("dropped events are flagged");
        assert!(scope.covers_file(&root.join("src/a.rs")));
        assert!(!scope.covers_file(&root.join(".git/HEAD")));
        assert!(filter.batch(&[ev(EventKind::Other, vec![root])]).rescan.is_none());
    }

    #[test]
    fn dropped_events_survive_the_debounce_queue() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let filter = EventFilter::new(root.clone(), &[]);
        let mut pending = PendingEvents::default();
        // Nothing but the flag: still something to deliver.
        push_event(&mut pending, &filter, &Event::new(EventKind::Other).set_flag(notify::event::Flag::Rescan));
        assert!(!pending.is_empty());
        push_event(&mut pending, &filter, &dropped(&root));
        assert!(filter.batch(&pending.into_events()).rescan.is_some());
    }

    const TRANSIENT_PATHS: &[&str] = &["fresh.txt", "src/fresh.rs", "src/tasks/fresh.py"];

    /// Delivers a whole debounce window without depending on OS scheduling.
    struct TransientWatcher(Box<dyn notify::EventHandler>);

    impl notify::Watcher for TransientWatcher {
        fn new<F: notify::EventHandler>(handler: F, _: notify::Config) -> notify::Result<Self> {
            Ok(Self(Box::new(handler)))
        }

        fn watch(&mut self, root: &Path, _: RecursiveMode) -> notify::Result<()> {
            for rel in TRANSIENT_PATHS {
                for kind in [
                    EventKind::Create(CreateKind::File),
                    EventKind::Modify(ModifyKind::Data(DataChange::Content)),
                    EventKind::Remove(RemoveKind::File),
                ] {
                    self.0.handle_event(Ok(Event::new(kind).add_path(root.join(rel))));
                }
            }
            for kind in [EventKind::Create(CreateKind::Folder), EventKind::Remove(RemoveKind::Folder)] {
                self.0.handle_event(Ok(Event::new(kind).add_path(root.join("new"))));
            }
            for (rel, kind) in [
                ("from.py", EventKind::Create(CreateKind::File)),
                ("from.py", EventKind::Modify(ModifyKind::Name(RenameMode::From))),
                ("to.py", EventKind::Modify(ModifyKind::Name(RenameMode::To))),
                ("to.py", EventKind::Remove(RemoveKind::File)),
            ] {
                self.0.handle_event(Ok(Event::new(kind).add_path(root.join(rel))));
            }
            for kind in [EventKind::Remove(RemoveKind::File), EventKind::Create(CreateKind::File)] {
                self.0.handle_event(Ok(Event::new(kind).add_path(root.join("kept.py"))));
            }
            Ok(())
        }

        fn unwatch(&mut self, _: &Path) -> notify::Result<()> {
            Ok(())
        }

        fn kind() -> WatcherKind {
            WatcherKind::NullWatcher
        }
    }

    #[test]
    fn debounce_preserves_transient_removals_and_atomic_replacements() {
        for mode in [WatchMode::Recursive, WatchMode::Flat, WatchMode::PerDirectory] {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            std::fs::write(root.join("kept.py"), "class Kept: pass\n").unwrap();
            let (tx, rx) = std::sync::mpsc::channel();
            let emit: Emit = Arc::new(move |b| tx.send(b.clone()).unwrap());
            let _watcher = Watcher::start_queued::<TransientWatcher>(
                &root,
                EventFilter::new(root.clone(), &[]),
                emit,
                mode,
                notify::Config::default(),
            )
            .unwrap();
            let batch = rx.recv_timeout(Duration::from_secs(5)).unwrap();
            let removed: BTreeSet<_> = batch.removed.into_iter().collect();
            let expected =
                TRANSIENT_PATHS.iter().copied().chain(["new", "from.py", "to.py"]).map(|rel| root.join(rel)).collect();
            assert_eq!(removed, expected, "{mode:?}: scans may have already published transient paths");
            assert_eq!(batch.modified, vec![root.join("kept.py")]);
            assert!(batch.created.is_empty());
        }
    }

    #[cfg(windows)]
    #[test]
    fn native_watch_reports_quickly_removed_files() {
        for mode in [WatchMode::Recursive, WatchMode::Flat, WatchMode::PerDirectory] {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            std::fs::create_dir_all(root.join("src/tasks")).unwrap();
            let batches: Arc<Mutex<Vec<FsBatch>>> = Arc::default();
            let watcher = {
                let batches = batches.clone();
                Watcher::start_with(
                    &root,
                    Vec::new(),
                    Arc::new(ide_core::NullSink),
                    Box::new(move |b| batches.lock().push(b.clone())),
                    mode,
                )
                .unwrap()
            };
            assert!(watcher.polling().is_none());
            assert_eq!(watcher.watch_count(), if mode == WatchMode::PerDirectory { 3 } else { 1 });
            let paths: Vec<_> = TRANSIENT_PATHS
                .iter()
                .filter(|rel| mode != WatchMode::Flat || !rel.contains('/'))
                .map(|rel| root.join(rel))
                .collect();
            for path in &paths {
                std::fs::write(path, "class FreshWidget:\n    pass\n").unwrap();
                std::fs::remove_file(path).unwrap();
            }
            assert!(
                wait_for(&batches, |b| paths.iter().all(|p| b.iter().any(|batch| batch.removed.contains(p)))),
                "{mode:?}: {:?}",
                batches.lock()
            );
            drop(watcher);
            let count = batches.lock().len();
            std::fs::write(root.join("after-drop.txt"), "x").unwrap();
            std::thread::sleep(DEBOUNCE * 2);
            assert_eq!(batches.lock().len(), count, "no callback after drop in {mode:?}");
        }
    }

    #[test]
    fn coalesces_and_filters() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(root.join(".git/refs/heads")).unwrap();
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        std::fs::write(root.join(".gitignore"), "*.log\n").unwrap();
        std::fs::write(root.join("a.txt"), "a").unwrap();
        std::fs::write(root.join("kept.txt"), "k").unwrap();
        std::fs::write(root.join("debug.log"), "x").unwrap();
        let filter = EventFilter::new(root.clone(), &["**/node_modules".into()]);

        let modify = EventKind::Modify(ModifyKind::Data(DataChange::Content));
        let events = vec![
            ev(EventKind::Create(CreateKind::File), vec![root.join("a.txt")]),
            ev(modify, vec![root.join("a.txt")]),
            ev(EventKind::Create(CreateKind::File), vec![root.join("gone.txt")]),
            ev(EventKind::Remove(RemoveKind::File), vec![root.join("gone.txt")]),
            ev(EventKind::Remove(RemoveKind::File), vec![root.join("kept.txt")]),
            ev(EventKind::Create(CreateKind::File), vec![root.join("kept.txt")]),
            ev(modify, vec![root.join("debug.log")]),
            ev(modify, vec![root.join("node_modules/x.js")]),
            ev(modify, vec![root.join(".git/objects/ab/cdef")]),
            ev(modify, vec![root.join(".git/index.lock")]),
            ev(modify, vec![root.join(".git/HEAD")]),
            ev(EventKind::Remove(RemoveKind::File), vec![root.join(".git/refs/heads/feature")]),
            ev(EventKind::Remove(RemoveKind::File), vec![root.join("old.txt")]),
            ev(EventKind::Modify(ModifyKind::Name(RenameMode::Both)), vec![root.join("from.txt"), root.join("a.txt")]),
        ];
        let batch = filter.batch(&events);
        assert_eq!(batch.created, vec![root.join("a.txt")]);
        assert_eq!(batch.vcs, vec![root.join(".git/HEAD"), root.join(".git/refs/heads/feature")]);
        assert_eq!(batch.modified, vec![root.join("kept.txt")]);
        assert_eq!(batch.removed, vec![root.join("from.txt"), root.join("gone.txt"), root.join("old.txt")]);
        assert_eq!(batch.ignored, vec![root.join("debug.log")], "ignored files are reported apart");
    }

    /// What FSEvents delivers when a file is deleted: its coalesced history flags as
    /// create, remove, then modify events, all for a path that no longer exists.
    #[test]
    fn fsevents_deletion_with_history_flags_is_a_removal() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let filter = EventFilter::new(root.clone(), &[]);
        let gone = root.join("src/Fresh.java");
        let batch = filter.batch(&[
            ev(EventKind::Create(CreateKind::File), vec![gone.clone()]),
            ev(EventKind::Remove(RemoveKind::File), vec![gone.clone()]),
            ev(EventKind::Modify(ModifyKind::Metadata(MetadataKind::Extended)), vec![gone.clone()]),
            ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), vec![gone.clone()]),
        ]);
        assert_eq!(batch.removed, vec![gone]);
        assert!(batch.created.is_empty() && batch.modified.is_empty());
    }

    #[test]
    fn atomic_save_temp_files_are_not_reported() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let temp = root.join(".a.py.openidea-tmp-42-0");
        std::fs::write(&temp, "x").unwrap();
        std::fs::write(root.join("a.py"), "x").unwrap();
        let filter = EventFilter::new(root.clone(), &[]);

        let batch = filter.batch(&[ev(EventKind::Create(CreateKind::File), vec![temp.clone()])]);
        assert!(batch.is_empty());
        let batch =
            filter.batch(&[ev(EventKind::Modify(ModifyKind::Name(RenameMode::Both)), vec![temp, root.join("a.py")])]);
        assert_eq!(batch.created, vec![root.join("a.py")]);
        assert!(batch.removed.is_empty());
    }

    /// Windows reports a folder as modified when an entry is added to it: the entry itself
    /// is the change. A running Laravel app writing a session file into a folder that is
    /// ignored from inside (`storage/framework/sessions/.gitignore: *`) or into an ignored
    /// folder must not read as an edit of the folder.
    #[test]
    fn a_folder_modified_by_its_entries_is_not_reported() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".gitignore"), "/public/build\n").unwrap();
        let sessions = root.join("storage/framework/sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        std::fs::write(sessions.join(".gitignore"), "*\n!.gitignore\n").unwrap();
        std::fs::create_dir_all(root.join("public/build")).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        for f in ["storage/framework/sessions/abc", "public/build/app.php", "src/new.php"] {
            std::fs::write(root.join(f), "x").unwrap();
        }
        let filter = EventFilter::new(root.clone(), &[]);
        let create_file = EventKind::Create(CreateKind::File);
        let touch = EventKind::Modify(ModifyKind::Any);

        let batch = filter.batch(&[
            ev(create_file, vec![sessions.join("abc")]),
            ev(touch, vec![sessions.clone()]),
            ev(create_file, vec![root.join("public/build/app.php")]),
            ev(touch, vec![root.join("public/build")]),
        ]);
        assert!(batch.created.is_empty() && batch.modified.is_empty() && batch.removed.is_empty(), "{batch:?}");
        // The folders still list what came: the project tree hears of them.
        assert_eq!(batch.excluded_dirs, vec![root.join("public/build"), sessions.clone()]);

        // A source file created next to it is still reported, its folder's touch is not.
        let batch = filter.batch(&[ev(create_file, vec![root.join("src/new.php")]), ev(touch, vec![root.join("src")])]);
        assert_eq!(batch.created, vec![root.join("src/new.php")]);
        assert!(batch.modified.is_empty(), "{batch:?}");
    }

    /// Excluded contents remain pruned; ignored contents go only to the index.
    #[test]
    fn excluded_directories_are_pruned_and_ignored_contents_are_index_only() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".gitignore"), "dist\n*.log\n").unwrap();
        std::fs::create_dir_all(root.join("target/debug")).unwrap();
        std::fs::create_dir_all(root.join("dist/assets")).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        for f in ["target/debug/out.o", "dist/app.js", "src/main.rs", "debug.log"] {
            std::fs::write(root.join(f), "x").unwrap();
        }
        let filter = EventFilter::new(root.clone(), &["**/target".into()]);
        let create_dir = EventKind::Create(CreateKind::Folder);
        let create_file = EventKind::Create(CreateKind::File);

        // The ignored / excluded directory itself is reported.
        let batch = filter.batch(&[ev(create_dir, vec![root.join("target")]), ev(create_dir, vec![root.join("dist")])]);
        assert_eq!(batch.created, vec![root.join("dist"), root.join("target")]);

        // Ignored contents, including files below ignored folders, stay apart
        // from normal worktree events. Explicitly excluded contents stay absent.
        let batch = filter.batch(&[
            ev(create_file, vec![root.join("target/debug/out.o")]),
            ev(create_file, vec![root.join("dist/app.js")]),
            ev(create_file, vec![root.join("debug.log")]),
        ]);
        assert!(batch.created.is_empty() && batch.modified.is_empty() && batch.removed.is_empty(), "{batch:?}");
        assert_eq!(batch.excluded_dirs, vec![root.clone(), root.join("dist"), root.join("target/debug")]);
        assert_eq!(batch.ignored, vec![root.join("debug.log"), root.join("dist/app.js")]);

        // An ignored file's edit and removal reach the index too (nothing else changes).
        let modify = EventKind::Modify(ModifyKind::Data(DataChange::Content));
        let batch = filter.batch(&[ev(modify, vec![root.join("debug.log")])]);
        assert_eq!(batch.ignored, vec![root.join("debug.log")]);
        assert!(!batch.is_empty() && batch.excluded_dirs.is_empty());
        std::fs::remove_file(root.join("debug.log")).unwrap();
        std::fs::remove_file(root.join("dist/app.js")).unwrap();
        let batch = filter.batch(&[
            ev(EventKind::Remove(RemoveKind::File), vec![root.join("debug.log")]),
            ev(EventKind::Remove(RemoveKind::File), vec![root.join("dist/app.js")]),
        ]);
        // A removed path can't tell file from folder: it goes out as a removal, as before.
        assert_eq!(batch.removed, vec![root.join("debug.log")]);
        assert_eq!(batch.ignored, vec![root.join("debug.log"), root.join("dist/app.js")]);

        // Sibling files in unignored directories still come through.
        let batch = filter.batch(&[ev(create_file, vec![root.join("src/main.rs")])]);
        assert_eq!(batch.created, vec![root.join("src/main.rs")]);

        // Removing the ignored / excluded directory reports the directory.
        std::fs::remove_dir_all(root.join("target")).unwrap();
        let batch = filter.batch(&[ev(EventKind::Remove(RemoveKind::Folder), vec![root.join("target")])]);
        assert_eq!(batch.removed, vec![root.join("target")]);
    }

    /// Generated sources below excluded or ignored build output are reported for language
    /// servers only; other build output, and the generated folders themselves, are not.
    #[test]
    fn generated_sources_in_build_output_are_reported_apart() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".gitignore"), "build/\n").unwrap();
        let api = root.join("target/generated-sources/openapi/src/main/java/api");
        let test = root.join("target/generated-test-sources/test-annotations/t");
        let gradle = root.join("build/generated/sources/annotationProcessor/java/main/g");
        for dir in [&api, &test, &gradle, &root.join("target/classes/api"), &root.join("build/classes")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let files = [
            api.join("OwnersApi.java"),
            test.join("T.java"),
            gradle.join("G.java"),
            root.join("target/classes/api/OwnersApi.class"),
            root.join("build/classes/G.class"),
        ];
        for f in &files {
            std::fs::write(f, "x").unwrap();
        }
        let filter = EventFilter::new(root.clone(), &["**/target".into()]);
        let create_file = EventKind::Create(CreateKind::File);
        let mut events: Vec<_> = files.iter().map(|f| ev(create_file, vec![f.clone()])).collect();
        events.push(ev(EventKind::Create(CreateKind::Folder), vec![api.clone()]));
        let batch = filter.batch(&events);
        assert!(batch.created.is_empty() && batch.modified.is_empty() && batch.removed.is_empty(), "{batch:?}");
        let mut expected = vec![api.join("OwnersApi.java"), test.join("T.java"), gradle.join("G.java")];
        expected.sort();
        assert_eq!(batch.generated.created, expected);
        assert_eq!(batch.ignored_changes.created, vec![root.join("build/classes/G.class")]);
        // The index still hears of ignored files.
        assert!(batch.ignored.contains(&gradle.join("G.java")));

        let modify = EventKind::Modify(ModifyKind::Data(DataChange::Content));
        let batch = filter.batch(&[ev(modify, vec![api.join("OwnersApi.java")])]);
        assert_eq!(batch.generated.modified, vec![api.join("OwnersApi.java")]);
        assert!(!batch.is_empty());

        std::fs::remove_file(api.join("OwnersApi.java")).unwrap();
        let batch = filter.batch(&[ev(EventKind::Remove(RemoveKind::File), vec![api.join("OwnersApi.java")])]);
        assert_eq!(batch.generated.removed, vec![api.join("OwnersApi.java")]);
    }

    #[test]
    fn git_internal_paths() {
        let g = |s: &str| EventFilter::git_internal(Path::new(s));
        assert_eq!(g("src/main.rs"), None);
        assert_eq!(g(".git/HEAD"), Some(true));
        assert_eq!(g(".git/index"), Some(true));
        assert_eq!(g(".git/config"), Some(true));
        assert_eq!(g(".git/config.worktree"), Some(true));
        assert_eq!(g(".git/config.lock"), Some(false));
        assert_eq!(g(".git/refs/heads/main"), Some(true));
        assert_eq!(g(".git/refs/heads/main.lock"), Some(false));
        assert_eq!(g(".git/objects/aa/bb"), Some(false));
        // The `.git` path itself: a repo dir, or a linked worktree's gitfile.
        assert_eq!(g(".git"), Some(true));
        assert_eq!(g("wt/.git"), Some(true));
        // Linked-worktree gitdir metadata below the main repository.
        assert_eq!(g(".git/worktrees/wt/HEAD"), Some(true));
        assert_eq!(g(".git/worktrees/wt/index.lock"), Some(false));
        for path in ["index", "config.worktree", "gitdir", "commondir", "locked", "refs", "refs/bisect/bad"] {
            assert_eq!(g(&format!(".git/worktrees/wt/{path}")), Some(true), "{path}");
        }
        // Scratch files Git and the IDE write during read-only queries.
        for path in ["openidea-index-1-2", "openidea-partial-index", "logs/HEAD", "ORIG_HEAD", "rebase-merge/done"] {
            assert_eq!(g(&format!(".git/worktrees/wt/{path}")), Some(false), "{path}");
        }
        // The depth-1 directories themselves: `git init` or the first
        // `git worktree add` creates them in an already-watched gitdir.
        assert_eq!(g(".git/refs"), Some(true));
        assert_eq!(g(".git/worktrees"), Some(true));
        assert_eq!(g(".git/info"), Some(true));
        assert_eq!(g(".git/objects"), Some(false));
    }

    #[test]
    fn fsmonitor_queries_in_linked_worktrees_do_not_refresh_vcs() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let filter = EventFilter::new(root.clone(), &[]);
        let git = root.join("repo/.git");
        let worktree = git.join("worktrees/topic");
        let daemon = worktree.join("fsmonitor--daemon");
        let cookie = daemon.join("cookies/123-1");
        let socket = worktree.join("fsmonitor--daemon.ipc");
        let head = worktree.join("HEAD");
        let mut pending = PendingEvents::default();
        for event in [
            ev(EventKind::Create(CreateKind::Folder), vec![daemon.clone()]),
            ev(EventKind::Create(CreateKind::File), vec![cookie.clone()]),
            ev(EventKind::Remove(RemoveKind::File), vec![cookie]),
            ev(EventKind::Modify(ModifyKind::Name(RenameMode::Any)), vec![socket]),
            ev(EventKind::Modify(ModifyKind::Any), vec![head.clone()]),
        ] {
            push_event(&mut pending, &filter, &event);
        }
        let batch = filter.batch(&pending.into_events());
        assert_eq!(batch.vcs, [head]);
        assert!(batch.created.is_empty() && batch.modified.is_empty() && batch.removed.is_empty());
        assert!(!filter.should_watch_dir(&daemon));
        assert!(!filter.should_watch_dir(&daemon.join("cookies")));
        assert!(filter.should_watch_dir(&git.join("worktrees/fsmonitor--daemon")));
    }

    #[test]
    fn git_metadata_directory_touches_do_not_refresh_vcs() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let filter = EventFilter::new(root.clone(), &[]);
        let modify = EventKind::Modify(ModifyKind::Any);
        for (dir, lock) in
            [(".git", "index.lock"), (".git/refs/heads", "main.lock"), (".git/worktrees/wt", "index.lock")]
        {
            let dir = root.join(dir);
            std::fs::create_dir_all(&dir).unwrap();
            let lock = dir.join(lock);
            let batch = filter.batch(&[
                ev(EventKind::Create(CreateKind::File), vec![lock.clone()]),
                ev(EventKind::Remove(RemoveKind::File), vec![lock]),
                ev(modify, vec![dir.clone()]),
            ]);
            assert!(batch.is_empty(), "{}: {batch:?}", dir.display());
            for kind in [EventKind::Create(CreateKind::Folder), EventKind::Remove(RemoveKind::Folder)] {
                let batch = filter.batch(&[ev(kind, vec![dir.clone()])]);
                assert_eq!(batch.vcs, vec![dir.clone()]);
            }
        }

        let gitfile = root.join("wt/.git");
        std::fs::create_dir_all(root.join("wt")).unwrap();
        std::fs::write(&gitfile, "gitdir: ../.git/worktrees/wt\n").unwrap();
        let index = root.join(".git/index");
        let head = root.join(".git/refs/heads/main");
        std::fs::write(&index, b"index data").unwrap();
        std::fs::write(&head, b"commit id").unwrap();
        for path in [gitfile, index, head] {
            let batch = filter.batch(&[ev(modify, vec![path.clone()])]);
            assert_eq!(batch.vcs, vec![path]);
        }
    }

    #[test]
    fn nested_gitignore_and_rule_changes_in_one_batch() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("pkg/gen")).unwrap();
        std::fs::write(root.join("pkg/.gitignore"), "gen/\n*.tmp\n").unwrap();
        for f in ["pkg/a.tmp", "pkg/gen/x.rs", "pkg/keep.rs", "b.tmp"] {
            std::fs::write(root.join(f), "x").unwrap();
        }
        let filter = EventFilter::new(root.clone(), &[]);
        let modify = EventKind::Modify(ModifyKind::Data(DataChange::Content));
        let touch = |paths: &[&str]| -> Vec<Event> { paths.iter().map(|p| ev(modify, vec![root.join(p)])).collect() };
        let (batch, rules) = filter.batch_detailed(&touch(&["pkg/a.tmp", "pkg/gen/x.rs", "pkg/keep.rs", "b.tmp"]));
        assert_eq!(batch.modified, vec![root.join("b.tmp"), root.join("pkg/keep.rs")]);
        assert_eq!(batch.ignored, vec![root.join("pkg/a.tmp"), root.join("pkg/gen/x.rs")]);
        assert!(rules.is_empty());
        assert!(filter.should_watch_dir(&root.join("pkg/gen")));

        // The nested .gitignore changes in the same batch as files it governs;
        // `pkg/.gitignore` sorts after `pkg/-x.tmp`, so order must not matter.
        std::fs::write(root.join("pkg/.gitignore"), "*.rs\n").unwrap();
        std::fs::write(root.join("pkg/-x.tmp"), "x").unwrap();
        let (batch, rules) =
            filter.batch_detailed(&touch(&["pkg/-x.tmp", "pkg/.gitignore", "pkg/keep.rs", "pkg/a.tmp"]));
        assert_eq!(batch.modified, vec![root.join("pkg/-x.tmp"), root.join("pkg/.gitignore"), root.join("pkg/a.tmp")]);
        assert_eq!(rules, vec![root.join("pkg")]);
        assert!(filter.should_watch_dir(&root.join("pkg/gen")));

        // .git/info/exclude is not reported but rebuilds the repository rules.
        std::fs::create_dir_all(root.join(".git/info")).unwrap();
        std::fs::write(root.join(".git/info/exclude"), "b.tmp\n").unwrap();
        let (batch, rules) = filter.batch_detailed(&touch(&[".git/info/exclude", "b.tmp"]));
        assert!(batch.modified.is_empty() && batch.vcs.is_empty(), "{batch:?}");
        assert_eq!(batch.ignored, vec![root.join("b.tmp")]);
        assert_eq!(rules, vec![root.clone()]);
    }

    #[test]
    fn only_rule_file_mutations_invalidate_subtrees() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(root.join(".git/info")).unwrap();
        std::fs::create_dir(root.join("pkg")).unwrap();
        let filter = EventFilter::new(root.clone(), &[]);
        for (rel, dir) in [
            (".git/info/exclude", root.clone()),
            ("pkg/.gitignore", root.join("pkg")),
            ("pkg/.ignore", root.join("pkg")),
        ] {
            let path = root.join(rel);
            std::fs::write(&path, "").unwrap();
            for kind in [EventKind::Any, EventKind::Other] {
                assert!(filter.batch(&[ev(kind, vec![path.clone()])]).ignore_rules.is_empty());
            }
            for kind in [
                EventKind::Create(CreateKind::File),
                EventKind::Modify(ModifyKind::Data(DataChange::Content)),
                EventKind::Remove(RemoveKind::File),
                EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
            ] {
                let paths = if matches!(kind, EventKind::Modify(ModifyKind::Name(_))) {
                    vec![path.clone(), path.with_extension("bak")]
                } else {
                    vec![path.clone()]
                };
                let batch = filter.batch(&[ev(kind, paths)]);
                assert_eq!(batch.ignore_rules.as_slice(), std::slice::from_ref(&dir), "{kind:?} on {rel}");
                assert!(!batch.is_empty());
            }
        }
    }

    #[test]
    fn access_events_do_not_reload_rules_or_report_changes() {
        for access in [
            AccessKind::Any,
            AccessKind::Read,
            AccessKind::Open(AccessMode::Read),
            AccessKind::Close(AccessMode::Read),
            AccessKind::Close(AccessMode::Write),
            AccessKind::Other,
        ] {
            for rel in [".git/info/exclude", ".gitignore", ".ignore", ".git/HEAD", "a.txt"] {
                let tmp = tempfile::tempdir().unwrap();
                let root = ide_core::canonicalize(tmp.path()).unwrap();
                std::fs::create_dir_all(root.join(".git/info")).unwrap();
                std::fs::create_dir(root.join("generated")).unwrap();
                let path = root.join(rel);
                std::fs::write(&path, "").unwrap();
                let filter = EventFilter::new(root.clone(), &[]);
                assert!(!filter.gitignore.is_ignored(&root.join("generated"), true));
                std::fs::write(&path, "generated/\n").unwrap();

                let (batch, rules) = filter.batch_detailed(&[ev(EventKind::Access(access), vec![path.clone()])]);
                assert!(batch.is_empty(), "{access:?} on {rel}: {batch:?}");
                assert!(rules.is_empty(), "{access:?} on {rel}: {rules:?}");
                assert!(
                    !filter.gitignore.is_ignored(&root.join("generated"), true),
                    "{access:?} on {rel} reloaded rules"
                );

                let (batch, rules) = filter.batch_detailed(&[ev(
                    EventKind::Modify(ModifyKind::Data(DataChange::Content)),
                    vec![path.clone()],
                )]);
                match rel {
                    ".git/info/exclude" | ".gitignore" | ".ignore" => {
                        assert_eq!(rules, vec![root.clone()], "{rel}");
                        assert!(
                            filter.gitignore.is_ignored(&root.join("generated"), true),
                            "{rel} did not reload rules"
                        );
                    }
                    ".git/HEAD" => {
                        assert_eq!(batch.vcs, vec![path]);
                        assert!(rules.is_empty());
                    }
                    _ => {
                        assert_eq!(batch.modified, vec![path]);
                        assert!(rules.is_empty());
                    }
                }
            }
        }
    }

    #[test]
    fn watch_dir_selection() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::write(root.join(".gitignore"), "/build\n").unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        let filter = EventFilter::new(root.clone(), &["**/node_modules".into()]);
        let w = |p: &str| filter.should_watch_dir(&root.join(p));
        assert!(filter.should_watch_dir(&root));
        assert!(w("src") && w("src/deep"));
        assert!(!w("node_modules") && !w("a/node_modules/b"));
        assert!(w("build") && w("src/build"));
        assert!(w(".git") && w(".git/refs") && w(".git/refs/heads") && w(".git/info"));
        assert!(!w(".git/objects") && !w(".git/objects/ab") && !w(".git/logs"));
        // Linked-worktree gitdirs are watched so worktrees added below the
        // project while it is open are discovered.
        assert!(w(".git/worktrees") && w(".git/worktrees/wt") && w(".git/worktrees/wt/refs/bisect"));
        assert!(!w(".git/worktrees/wt/rebase-merge") && !w(".git/worktrees/wt/logs"));
        assert!(!filter.should_watch_dir(Path::new("/elsewhere")));
        // Excludes are replaced in place (Watcher::set_excludes).
        *filter.excludes.write() = ExcludeMatcher::new(&["gen".into()]);
        assert!(w("node_modules") && !w("src/gen"));
    }

    fn watcher_state(w: &Watcher) -> &DirState {
        &w.inner.state
    }

    fn wait_for(events: &Mutex<Vec<FsBatch>>, pred: impl Fn(&[FsBatch]) -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if pred(&events.lock()) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    fn all_paths(b: &[FsBatch]) -> BTreeSet<PathBuf> {
        b.iter().flat_map(|b| b.created.iter().chain(&b.modified).chain(&b.removed).cloned()).collect()
    }

    #[test]
    fn file_coverage_tracks_exclusions_and_watch_mode() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let sink: SharedSink = Arc::new(|_e: IdeEvent| {});
        let watcher =
            Watcher::start_with(&root, vec!["target".into()], sink.clone(), Box::new(|_| {}), WatchMode::Recursive)
                .unwrap();
        assert!(watcher.covers_file(&root.join("src/main.rs")));
        assert!(!watcher.covers_file(&root.join("target/generated-sources/Api.java")));
        assert!(!watcher.covers_file(&root.with_extension("outside")));
        assert!(!watcher.covers_file(&root.join(".git/HEAD")));
        watcher.set_excludes(&["dist".into()]);
        assert!(watcher.covers_file(&root.join("target/generated-sources/Api.java")));
        assert!(!watcher.covers_file(&root.join("dist/generated.ts")));

        let flat = Watcher::start_with(&root, Vec::new(), sink, Box::new(|_| {}), WatchMode::Flat).unwrap();
        assert!(flat.covers_file(&root.join("file.txt")));
        assert!(!flat.covers_file(&root.join("src/file.txt")));
    }

    #[test]
    fn per_directory_mode_skips_excluded_dirs_and_follows_new_ones() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for d in ["src/a", "node_modules/x/y", "target/debug", ".git/refs/heads", ".git/objects/aa", "lib/out"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        std::fs::write(root.join("lib/.gitignore"), "out/\n").unwrap();
        let batches: Arc<Mutex<Vec<FsBatch>>> = Arc::default();
        let sink: SharedSink = Arc::new(|_e: IdeEvent| {});
        let watcher = {
            let batches = batches.clone();
            Watcher::start_with(
                &root,
                vec!["**/node_modules".into(), "target".into()],
                sink,
                Box::new(move |b| batches.lock().push(b.clone())),
                WatchMode::PerDirectory,
            )
            .unwrap()
        };
        // root, src, src/a, lib, lib/out, .git, .git/refs, .git/refs/heads
        assert_eq!(watcher.watch_count(), 8);

        // A new directory tree created in one go: its contents are reported
        // even when written before the watch on it was registered.
        std::fs::create_dir_all(root.join("src/new/inner")).unwrap();
        std::fs::write(root.join("src/new/inner/f.rs"), "x").unwrap();
        assert!(
            wait_for(&batches, |b| all_paths(b).contains(&root.join("src/new/inner/f.rs"))),
            "{:?}",
            batches.lock()
        );
        assert!(watcher.watch_count() >= 9);
        // ...and later writes inside it are seen through the new watches.
        std::thread::sleep(Duration::from_millis(200));
        std::fs::write(root.join("src/new/inner/g.rs"), "x").unwrap();
        assert!(wait_for(&batches, |b| all_paths(b).contains(&root.join("src/new/inner/g.rs"))));

        std::fs::write(root.join("node_modules/x/y/z.js"), "x").unwrap();
        std::fs::write(root.join("lib/out/o.txt"), "x").unwrap();
        std::fs::write(root.join("src/a/after.rs"), "x").unwrap();
        assert!(wait_for(&batches, |b| all_paths(b).contains(&root.join("src/a/after.rs"))));
        let paths = all_paths(&batches.lock());
        let excluded = root.join("node_modules");
        assert!(!paths.iter().any(|p| p != &excluded && p.starts_with(&excluded)), "{paths:?}");
        assert!(!paths.contains(&root.join("lib/out/o.txt")));

        // Un-ignoring lib/out keeps its existing filename watch.
        let before = watcher.watch_count();
        std::fs::write(root.join("lib/.gitignore"), "*.log\n").unwrap();
        assert!(wait_for(&batches, |b| all_paths(b).contains(&root.join("lib/.gitignore"))));
        assert_eq!(watcher.watch_count(), before);
        std::fs::write(root.join("lib/out/now.txt"), "x").unwrap();
        assert!(wait_for(&batches, |b| all_paths(b).contains(&root.join("lib/out/now.txt"))));

        // Removed directories drop their watches. Only checked with inotify:
        // FSEvents (where this mode is not the default) sometimes drops the
        // removal of a directory that is itself a watch root.
        if cfg!(target_os = "linux") {
            let before = watcher.watch_count();
            std::fs::remove_dir_all(root.join("src/new")).unwrap();
            assert!(
                wait_for(&batches, |b| b.iter().any(|b| b.removed.contains(&root.join("src/new")))),
                "{:?}",
                batches.lock()
            );
            let deadline = Instant::now() + Duration::from_secs(5);
            while watcher.watch_count() > before - 2 && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            assert_eq!(watcher.watch_count(), before - 2);
        } else {
            let before = watcher.watch_count();
            watcher_state(&watcher).unwatch_tree(&root.join("src/new"));
            assert_eq!(watcher.watch_count(), before - 2);
        }

        drop(watcher);
        let n = batches.lock().len();
        std::fs::write(root.join("src/after-drop.txt"), "x").unwrap();
        std::thread::sleep(Duration::from_millis(400));
        assert_eq!(batches.lock().len(), n, "no events after drop");
    }

    #[test]
    fn reported_changes_go_through_the_watcher_and_restore_lost_watches() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for d in ["src/service", "target"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        std::fs::write(root.join("src/service/Edited.java"), "class Edited {}").unwrap();
        std::fs::write(root.join("src/service/Gone.java"), "class Gone {}").unwrap();
        let batches: Arc<Mutex<Vec<FsBatch>>> = Arc::default();
        let events: Arc<Mutex<Vec<IdeEvent>>> = Arc::default();
        let sink: SharedSink = {
            let events = events.clone();
            Arc::new(move |e: IdeEvent| events.lock().push(e))
        };
        let watcher = {
            let batches = batches.clone();
            Watcher::start_with(
                &root,
                vec!["target".into()],
                sink,
                Box::new(move |b| batches.lock().push(b.clone())),
                WatchMode::PerDirectory,
            )
            .unwrap()
        };
        // FSEvents can report the folders created just before the watch started; a file created
        // now is reported after them.
        let started = root.join("started.txt");
        std::fs::write(&started, "").unwrap();
        assert!(wait_for(&batches, |b| all_paths(b).contains(&started)), "{:?}", batches.lock());
        batches.lock().clear();
        // The OS drops the events of `src` (and the watches below it): nothing reports the changes.
        let state = watcher_state(&watcher);
        state.unwatch_tree(&root.join("src"));
        let before = watcher.watch_count();
        let created = root.join("src/service/capitalisation/Added.java");
        std::fs::create_dir_all(created.parent().unwrap()).unwrap();
        std::fs::write(&created, "class Added {}").unwrap();
        let edited = root.join("src/service/Edited.java");
        std::fs::write(&edited, "class Edited { int x; }").unwrap();
        let gone = root.join("src/service/Gone.java");
        std::fs::remove_file(&gone).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        // Windows keeps delivering a removed watch's events, so only elsewhere is nothing reported.
        if !cfg!(windows) {
            assert!(batches.lock().is_empty(), "{:?}", batches.lock());
        }

        watcher.report(std::slice::from_ref(&created), std::slice::from_ref(&edited), std::slice::from_ref(&gone));
        watcher.report(&[root.join("target/Built.java")], &[], &[]);
        assert!(
            wait_for(&batches, |b| {
                b.iter().any(|b| b.created.contains(&created))
                    && b.iter().any(|b| b.modified.contains(&edited))
                    && b.iter().any(|b| b.removed.contains(&gone))
            }),
            "{:?}",
            batches.lock()
        );
        assert!(!all_paths(&batches.lock()).contains(&root.join("target/Built.java")), "excluded folders stay out");
        assert!(
            events
                .lock()
                .iter()
                .any(|e| matches!(e, IdeEvent::FsChanged { created: c, .. } if c.iter().any(|p| p.0 == created))),
            "the windows hear of it too"
        );
        // The folders are watched again: later writes in them come from the OS.
        assert!(watcher.watch_count() > before);
        std::thread::sleep(Duration::from_millis(200));
        for later in ["src/service/capitalisation/Later.java", "src/service/Other.java", "src/Top.java"] {
            let later = root.join(later);
            std::fs::write(&later, "class Later {}").unwrap();
            assert!(wait_for(&batches, |b| all_paths(b).contains(&later)), "{later:?}: {:?}", batches.lock());
        }
    }

    #[test]
    fn per_directory_mode_watches_the_rest_of_a_large_tree_after_start() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let dirs = SYNC_WATCH_BUDGET + 40;
        for i in 0..dirs {
            std::fs::create_dir_all(root.join(format!("d{i:03}"))).unwrap();
        }
        std::fs::create_dir_all(root.join("node_modules/x")).unwrap();
        let batches: Arc<Mutex<Vec<FsBatch>>> = Arc::default();
        let sink: SharedSink = Arc::new(|_e: IdeEvent| {});
        let watcher = {
            let batches = batches.clone();
            Watcher::start_with(
                &root,
                vec!["**/node_modules".into()],
                sink,
                Box::new(move |b| batches.lock().push(b.clone())),
                WatchMode::PerDirectory,
            )
            .unwrap()
        };
        let deadline = Instant::now() + Duration::from_secs(10);
        while watcher.watch_count() < dirs + 1 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        // root and every d*, but not node_modules
        assert_eq!(watcher.watch_count(), dirs + 1);
        std::thread::sleep(Duration::from_millis(200));
        for i in [0, dirs - 1] {
            let file = root.join(format!("d{i:03}/f.rs"));
            std::fs::write(&file, "x").unwrap();
            assert!(wait_for(&batches, |b| all_paths(b).contains(&file)), "{file:?}");
        }
    }

    #[test]
    fn per_directory_mode_follows_worktree_registrations() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for d in ["wt", ".git/refs/heads"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        // The worktree's gitfile is written before any watch on the worktree
        // directory could register it — the same window a real
        // `git worktree add` runs into.
        std::fs::write(root.join("wt/.git"), "gitdir: ../.git/worktrees/wt\n").unwrap();
        let batches: Arc<Mutex<Vec<FsBatch>>> = Arc::default();
        let sink: SharedSink = Arc::new(|_e: IdeEvent| {});
        let watcher = {
            let batches = batches.clone();
            Watcher::start_with(
                &root,
                Vec::new(),
                sink,
                Box::new(move |b| batches.lock().push(b.clone())),
                WatchMode::PerDirectory,
            )
            .unwrap()
        };
        // Registering the worktree in the main gitdir surfaces as VCS metadata
        // (the deepest directory itself may be created before its parent gains
        // a watch, so `.git/worktrees` is the event that reliably fires)...
        std::fs::create_dir_all(root.join(".git/worktrees/wt")).unwrap();
        assert!(
            wait_for(&batches, |b| b.iter().any(|b| b.vcs.contains(&root.join(".git/worktrees")))),
            "{:?}",
            batches.lock()
        );
        // ...and the registered gitdir gains a watch, so writes inside it are
        // seen even though nothing reported the directory itself.
        std::thread::sleep(Duration::from_millis(200));
        std::fs::write(root.join(".git/worktrees/wt/HEAD"), "ref: refs/heads/topic\n").unwrap();
        assert!(
            wait_for(&batches, |b| b.iter().any(|b| b.vcs.contains(&root.join(".git/worktrees/wt/HEAD")))),
            "{:?}",
            batches.lock()
        );
        drop(watcher);
    }

    #[test]
    fn flat_mode_reports_the_roots_own_entries_only() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(root.join("sub")).unwrap();
        let batches: Arc<Mutex<Vec<FsBatch>>> = Arc::default();
        let sink: SharedSink = Arc::new(|_e: IdeEvent| {});
        let watcher = {
            let batches = batches.clone();
            Watcher::start_with(
                &root,
                Vec::new(),
                sink,
                Box::new(move |b| batches.lock().push(b.clone())),
                WatchMode::Flat,
            )
            .unwrap()
        };
        assert_eq!(watcher.watch_count(), 1);
        std::fs::write(root.join("sub/deep.txt"), "x").unwrap();
        std::fs::write(root.join("a.txt"), "x").unwrap();
        assert!(wait_for(&batches, |b| all_paths(b).contains(&root.join("a.txt"))), "{:?}", batches.lock());
        std::thread::sleep(Duration::from_millis(300));
        assert!(!all_paths(&batches.lock()).contains(&root.join("sub/deep.txt")));
    }

    /// inotify that accepts `ALLOWED` watches and then runs out (`ENOSPC`, which
    /// notify reports as `MaxFilesWatch`), and can't read directories named
    /// `locked`. It reports no events, so only polling sees changes.
    #[derive(Default)]
    struct LimitedWatcher<const ALLOWED: usize> {
        watched: usize,
    }

    impl<const ALLOWED: usize> notify::Watcher for LimitedWatcher<ALLOWED> {
        fn new<F: notify::EventHandler>(_: F, _: notify::Config) -> notify::Result<Self> {
            Ok(Self::default())
        }

        fn watch(&mut self, path: &Path, _: RecursiveMode) -> notify::Result<()> {
            if path.ends_with("locked") {
                return Err(notify::Error::io(std::io::ErrorKind::PermissionDenied.into()).add_path(path.into()));
            }
            if self.watched == ALLOWED {
                return Err(notify::Error::new(ErrorKind::MaxFilesWatch).add_path(path.into()));
            }
            self.watched += 1;
            Ok(())
        }

        fn unwatch(&mut self, _: &Path) -> notify::Result<()> {
            Ok(())
        }

        fn kind() -> WatcherKind {
            WatcherKind::Inotify
        }
    }

    thread_local! {
        pub(super) static ROOT_LOOKUPS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    #[test]
    fn removed_batch_scans_the_watches_once() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for module in 0..4 {
            for leaf in 0..5 {
                let dir = root.join(format!("m{module}/s{leaf}"));
                std::fs::create_dir_all(&dir).unwrap();
                for file in 0..20 {
                    std::fs::write(dir.join(format!("F{file}.java")), "x").unwrap();
                }
            }
        }
        for dir in ["pkg/gen/deep", "deps/dep", ".git/refs/heads"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::fs::write(root.join("pkg/.gitignore"), "gen/\n").unwrap();
        let state = quiet_directory_state(&root, false);
        state.watch_tree(&root, false, &mut FsBatch::default());
        let watched = state.watched.lock().len();
        assert!(state.watched.lock().contains(&root.join("pkg/gen/deep")));

        ROOT_LOOKUPS.with(|n| n.set(0));
        let edited = root.join("m3/s0/F0.java");
        state.update_watches(&mut FsBatch { modified: vec![edited], ..FsBatch::default() }, &[]);
        assert_eq!(ROOT_LOOKUPS.with(std::cell::Cell::get), 0, "a batch without removals scans nothing");

        // Two whole modules, a leaf whose parent stays, an ignored subtree and an excluded
        // folder, with every directory and file below them reported.
        let mut removed = Vec::new();
        for gone in ["m0", "m1", "m2/s3", "pkg/gen", "deps"] {
            let gone = root.join(gone);
            let mut stack = vec![gone.clone()];
            while let Some(path) = stack.pop() {
                if path.is_dir() {
                    stack.extend(std::fs::read_dir(&path).unwrap().map(|e| e.unwrap().path()));
                }
                removed.push(path);
            }
            std::fs::remove_dir_all(&gone).unwrap();
        }
        removed.sort();
        let expected: HashSet<PathBuf> =
            state.watched.lock().iter().filter(|p| !removed.iter().any(|r| p.starts_with(r))).cloned().collect();

        ROOT_LOOKUPS.with(|n| n.set(0));
        state.update_watches(&mut FsBatch { removed: removed.clone(), ..FsBatch::default() }, &[]);

        let lookups = ROOT_LOOKUPS.with(std::cell::Cell::get);
        assert!(
            lookups > 0 && lookups <= watched,
            "{lookups} lookups for {} removed paths and {watched} watches",
            removed.len()
        );
        assert_eq!(*state.watched.lock(), expected);
    }

    #[test]
    fn removing_an_unwatched_directory_drops_the_watches_below_it() {
        for polled in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            for dir in ["sub/.git/refs/heads", "sub/src"] {
                std::fs::create_dir_all(root.join(dir)).unwrap();
            }
            let state = quiet_directory_state(&root, polled);
            state.watch_tree(&root, false, &mut FsBatch::default());
            // What `set_excludes(["sub"])` leaves: the nested repository's metadata is watched
            // regardless of excludes.
            for dir in ["sub/src", "sub"] {
                state.remove_watch(&root.join(dir));
            }
            assert!(state.watched.lock().contains(&root.join("sub/.git/refs/heads")), "polled={polled}");
            std::fs::remove_dir_all(root.join("sub")).unwrap();

            state.update_watches(&mut FsBatch { removed: vec![root.join("sub")], ..FsBatch::default() }, &[]);

            assert_eq!(*state.watched.lock(), HashSet::from([root.clone()]), "polled={polled}");
        }
    }

    fn quiet_directory_state(root: &Path, polled: bool) -> DirState {
        let watcher: Box<dyn notify::Watcher + Send> = if polled {
            Box::new(PollWatcher::new(|_| {}, notify::Config::default().with_manual_polling()).unwrap())
        } else {
            Box::new(LimitedWatcher::<{ usize::MAX }>::default())
        };
        DirState {
            filter: EventFilter::new(root.to_path_buf(), &["deps".into()]),
            mode: WatchMode::PerDirectory,
            watcher: Mutex::new(Some(watcher)),
            watched: Mutex::default(),
            queue: Mutex::default(),
            wake: Condvar::new(),
            stop: AtomicBool::new(false),
            exhausted: Mutex::new(None),
            failed: AtomicBool::new(false),
            rewatches: Mutex::default(),
            known_files: OnceLock::new(),
        }
    }

    #[test]
    fn per_directory_and_polling_register_ignored_but_not_excluded_directories() {
        for polled in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            for dir in [".git/info", ".git/objects/aa", "local/deep", "pkg/gen/deep", "deps/dep"] {
                std::fs::create_dir_all(root.join(dir)).unwrap();
            }
            std::fs::write(root.join(".git/info/exclude"), "local/\n").unwrap();
            std::fs::write(root.join("pkg/.gitignore"), "gen/\n").unwrap();
            let state = quiet_directory_state(&root, polled);
            let deferred = state.watch_tree_bounded(&root, 2);
            assert!(!deferred.is_empty());
            let mut found = FsBatch::default();
            state.watch_stack(deferred, false, &mut found, None);
            assert!(found.is_empty(), "startup registration must not publish existing files");
            let expected = ["", ".git", ".git/info", "local", "local/deep", "pkg", "pkg/gen", "pkg/gen/deep"]
                .into_iter()
                .map(|rel| root.join(rel))
                .collect::<HashSet<_>>();
            assert_eq!(*state.watched.lock(), expected, "polled={polled}");

            // Rule changes reclassify filenames without dropping ignored watches.
            for rule in [".git/info/exclude", "pkg/.gitignore"] {
                let (mut batch, dirs) = state.filter.batch_detailed(&[ev(
                    EventKind::Modify(ModifyKind::Data(DataChange::Content)),
                    vec![root.join(rule)],
                )]);
                state.update_watches(&mut batch, &dirs);
                assert_eq!(*state.watched.lock(), expected, "resync {rule}, polled={polled}");
            }
        }
    }

    /// A state whose `known_files` answers with the files listed below `root` now, as an index does.
    fn state_with_known_files(root: &Path, mode: WatchMode) -> DirState {
        let state = DirState { mode, ..quiet_directory_state(root, false) };
        let mut known = Vec::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                if entry.file_type().unwrap().is_dir() { stack.push(entry.path()) } else { known.push(entry.path()) }
            }
        }
        let _ = state.known_files.set(Box::new(move |folders, limit| {
            let below = |p: &&PathBuf| folders.iter().any(|dir| p.starts_with(dir) && *p != dir);
            let files: Vec<PathBuf> = known.iter().filter(below).cloned().collect();
            (files.len() <= limit).then_some(files)
        }));
        state
    }

    /// The batch the listeners get for `events`.
    fn delivered(state: &DirState, events: &[Event]) -> FsBatch {
        let mut pending = PendingEvents::default();
        for event in events {
            let mut changes = QueuedChanges::default();
            queue_changes(&state.filter, event, &mut changes);
            pending.add(changes, Instant::now());
        }
        let renamed = std::mem::take(&mut pending.renamed);
        let (mut batch, rule_dirs, folders) = state.filter.batch_with_folders(&pending.into_events());
        if state.mode == WatchMode::PerDirectory {
            state.update_watches(&mut batch, &rule_dirs);
        }
        state.add_folder_files(&mut batch, folders, &renamed);
        batch
    }

    fn write_all(root: &Path, files: &[&str]) {
        for file in files {
            std::fs::create_dir_all(root.join(file).parent().unwrap()).unwrap();
            std::fs::write(root.join(file), "x").unwrap();
        }
    }

    /// A rename as each platform reports it.
    fn rename_events(from: &Path, to: &Path) -> [Vec<Event>; 3] {
        let name = |mode, path: &Path| ev(EventKind::Modify(ModifyKind::Name(mode)), vec![path.to_path_buf()]);
        [
            vec![name(RenameMode::Any, from), name(RenameMode::Any, to)],
            vec![name(RenameMode::From, from), name(RenameMode::To, to)],
            vec![ev(EventKind::Modify(ModifyKind::Name(RenameMode::Both)), vec![from.to_path_buf(), to.to_path_buf()])],
        ]
    }

    #[test]
    fn a_renamed_folder_brings_its_files() {
        for mode in [WatchMode::Recursive, WatchMode::PerDirectory] {
            for style in 0..3 {
                let tmp = tempfile::tempdir().unwrap();
                let root = ide_core::canonicalize(tmp.path()).unwrap();
                write_all(&root, &[".git/HEAD", "a/x.rs", "a/deep/y.rs", "a/gone.rs", "a/out/z.rs", "a/deps/d.rs"]);
                std::fs::write(root.join(".gitignore"), "out/\n").unwrap();
                let state = state_with_known_files(&root, mode);
                state.watch_tree(&root, false, &mut FsBatch::default());
                // A file goes just before the rename and one comes just after it: both have events of
                // their own, which must not pass for a complete list.
                std::fs::remove_file(root.join("a/gone.rs")).unwrap();
                std::fs::rename(root.join("a"), root.join("b")).unwrap();
                write_all(&root, &["b/new.rs"]);
                let mut events = vec![ev(EventKind::Remove(RemoveKind::File), vec![root.join("a/gone.rs")])];
                events.extend(rename_events(&root.join("a"), &root.join("b")).into_iter().nth(style).unwrap());
                events.push(ev(EventKind::Create(CreateKind::File), vec![root.join("b/new.rs")]));
                let batch = delivered(&state, &events);

                let paths = |rel: &[&str]| rel.iter().map(|p| root.join(p)).collect::<Vec<_>>();
                assert_eq!(
                    batch.created,
                    paths(&["b", "b/deep", "b/deep/y.rs", "b/new.rs", "b/x.rs"]),
                    "{mode:?} {style}"
                );
                assert!(batch.ignored.contains(&root.join("b/out")), "{batch:?}");
                let unreported = ["a/deep/y.rs", "a/x.rs"].map(|p| root.join(p));
                assert!(unreported.iter().all(|p| batch.with_folder.contains(p)), "{batch:?}");
                assert!(!batch.with_folder.contains(&root.join("a")), "{batch:?}");
                for file in ["a", "a/deep/y.rs", "a/gone.rs", "a/x.rs"] {
                    assert!(batch.removed.contains(&root.join(file)), "{mode:?} {style} {file}: {batch:?}");
                }
                assert!(!batch.removed.iter().any(|p| p.starts_with(root.join("b"))), "{batch:?}");
            }
        }
    }

    /// macOS clones a folder in one step, with one event.
    #[test]
    fn a_folder_created_in_one_step_brings_its_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let state = state_with_known_files(&root, WatchMode::Recursive);
        write_all(&root, &["copy/x.rs", "copy/deep/y.rs"]);
        let batch = delivered(&state, &[ev(EventKind::Create(CreateKind::Folder), vec![root.join("copy")])]);
        let expected = ["copy", "copy/deep", "copy/deep/y.rs", "copy/x.rs"].map(|p| root.join(p));
        assert_eq!((batch.created, batch.removed), (expected.to_vec(), Vec::new()));
    }

    #[test]
    fn what_the_os_reported_is_not_marked_as_brought_along() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        write_all(&root, &[".git/HEAD", "b/x.rs", "b/y.rs", "b/out/z.rs"]);
        std::fs::write(root.join(".gitignore"), "out/\n").unwrap();
        let state = state_with_known_files(&root, WatchMode::Recursive);
        let renamed = ev(EventKind::Modify(ModifyKind::Name(RenameMode::Any)), vec![root.join("b")]);
        let created = ["b/out", "b/x.rs"].map(|p| ev(EventKind::Create(CreateKind::Any), vec![root.join(p)]));
        let batch = delivered(&state, &[&[renamed][..], &created].concat());
        assert_eq!(batch.with_folder, vec![root.join("b/y.rs")], "{batch:?}");
        assert!(batch.ignored.contains(&root.join("b/out")), "{batch:?}");
    }

    #[test]
    fn files_still_on_disk_are_not_reported_as_removed() {
        for mode in [WatchMode::Recursive, WatchMode::PerDirectory] {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            write_all(&root, &["a/x.rs", "a/y.rs"]);
            let state = state_with_known_files(&root, mode);
            state.watch_tree(&root, false, &mut FsBatch::default());
            std::fs::rename(root.join("a"), root.join("b")).unwrap();
            let events = &rename_events(&root.join("a"), &root.join("b"))[1];
            let mut pending = PendingEvents::default();
            for event in events {
                let mut changes = QueuedChanges::default();
                queue_changes(&state.filter, event, &mut changes);
                pending.add(changes, Instant::now());
            }
            let renamed = std::mem::take(&mut pending.renamed);
            let (mut batch, _, folders) = state.filter.batch_with_folders(&pending.into_events());
            assert!(batch.removed.contains(&root.join("a")), "{batch:?}");
            // The folder is made again under its old name after the batch looked for it.
            write_all(&root, &["a/x.rs"]);
            state.add_folder_files(&mut batch, folders, &renamed);
            assert!(!batch.removed.contains(&root.join("a/x.rs")), "{mode:?} {batch:?}");
            assert!(batch.removed.contains(&root.join("a/y.rs")), "{mode:?} {batch:?}");
        }
    }

    #[test]
    fn a_folder_whose_name_a_file_takes_at_once_reports_its_files_as_gone() {
        for mode in [WatchMode::Recursive, WatchMode::PerDirectory] {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            write_all(&root, &["a/deep/x.rs"]);
            let state = state_with_known_files(&root, mode);
            std::fs::rename(root.join("a"), root.join("b")).unwrap();
            std::fs::write(root.join("a"), "").unwrap();
            let rename = |mode, name| ev(EventKind::Modify(ModifyKind::Name(mode)), vec![root.join(name)]);
            let created = ev(EventKind::Create(CreateKind::File), vec![root.join("a")]);
            for from in [RenameMode::Any, RenameMode::From] {
                let to = if from == RenameMode::Any { from } else { RenameMode::To };
                let batch = delivered(&state, &[rename(from, "a"), rename(to, "b"), created.clone()]);
                assert_eq!(batch.removed, vec![root.join("a/deep/x.rs")], "{from:?}");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn files_that_cannot_be_looked_at_are_not_reported_as_removed() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        write_all(&root, &["a/old.rs", "a/locked/live.rs", "next/locked/live.rs"]);
        let state = state_with_known_files(&root, WatchMode::Recursive);
        std::fs::remove_dir_all(root.join("a")).unwrap();
        std::fs::rename(root.join("next"), root.join("a")).unwrap();
        let locked = root.join("a/locked");
        let mode = |mode| std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(mode)).unwrap();
        mode(0o000);
        let blocked = locked.join("live.rs").symlink_metadata().is_err(); // Not for root.
        let events = [ev(EventKind::Modify(ModifyKind::Name(RenameMode::Any)), vec![root.join("a")])];
        let batch = delivered(&state, &events);
        mode(0o755);
        assert!(batch.removed.contains(&root.join("a/old.rs")), "{batch:?}");
        assert!(!blocked || !batch.removed.contains(&locked.join("live.rs")), "{batch:?}");
    }

    #[test]
    fn a_folder_past_the_limit_is_reported_alone_on_both_sides() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        // Fewer files than the limit, more entries with the folders.
        for dir in 0..600 {
            std::fs::create_dir_all(root.join(format!("a/d{dir}"))).unwrap();
        }
        for file in 0..9_990 {
            std::fs::write(root.join(format!("a/d{}/f{file}", file % 600)), "").unwrap();
        }
        let state = state_with_known_files(&root, WatchMode::Recursive);
        std::fs::rename(root.join("a"), root.join("b")).unwrap();
        let batch = delivered(&state, &rename_events(&root.join("a"), &root.join("b"))[0]);
        assert_eq!((batch.created, batch.removed), (vec![root.join("b")], vec![root.join("a")]));

        // What is left fits.
        for dir in 10..600 {
            std::fs::remove_dir_all(root.join(format!("b/d{dir}"))).unwrap();
        }
        let state = state_with_known_files(&root, WatchMode::Recursive);
        std::fs::rename(root.join("b"), root.join("a")).unwrap();
        let batch = delivered(&state, &rename_events(&root.join("b"), &root.join("a"))[0]);
        let files = 10 * 9_990_usize.div_ceil(600);
        assert_eq!((batch.created.len(), batch.removed.len()), (1 + 10 + files, 1 + files));
    }

    #[test]
    fn a_case_only_rename_lists_no_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        write_all(&root, &["notes/x.rs"]);
        if !root.join("NOTES").exists() {
            return; // Case counts on this volume.
        }
        for (style, events) in rename_events(&root.join("notes"), &root.join("Notes")).iter().enumerate() {
            let state = state_with_known_files(&root, WatchMode::Recursive);
            std::fs::rename(root.join("notes"), root.join("Notes")).unwrap();
            let (batch, alone) = (delivered(&state, events), state.filter.batch(events));
            std::fs::rename(root.join("Notes"), root.join("notes")).unwrap();
            assert_same_batch(&batch, &alone);
            assert!(batch.removed.is_empty(), "{style}: {batch:?}");
        }
    }

    #[test]
    fn a_folder_reported_file_by_file_is_not_looked_up() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        write_all(&root, &["new/x.rs", "part/x.rs", "part/deep/y.rs"]);
        let state = quiet_directory_state(&root, false);
        let state = DirState { mode: WatchMode::Recursive, ..state };
        let asked: Arc<Mutex<Vec<PathBuf>>> = Arc::default();
        let _ = state.known_files.set({
            let asked = asked.clone();
            Box::new(move |folders, _| {
                asked.lock().extend_from_slice(folders);
                Some(Vec::new())
            })
        });
        let created = ["new", "new/x.rs", "part", "part/x.rs"]
            .map(|p| ev(EventKind::Create(CreateKind::Any), vec![root.join(p)]));
        let removed = ["old", "old/x.rs"].map(|p| ev(EventKind::Remove(RemoveKind::Any), vec![root.join(p)]));
        let batch = delivered(&state, &[&created[..], &removed[..]].concat());
        // `part` arrived whole and was written to: the event for one file doesn't stand for the rest.
        assert_eq!(batch.with_folder, ["part/deep", "part/deep/y.rs"].map(|p| root.join(p)));
        let asked = asked.lock();
        assert!(!asked.contains(&root.join("new")) && asked.contains(&root.join("part")), "{asked:?}");
        // Only Windows can't tell a deleted file from a folder moved away.
        assert_eq!(asked.contains(&root.join("old")), cfg!(windows), "{asked:?}");
    }

    #[test]
    fn a_replaced_folder_swaps_its_files_under_its_own_rules() {
        // macOS resolves both moves by what is there now; Windows tells removal and creation apart.
        for style in 0..2 {
            let tmp = tempfile::tempdir().unwrap();
            let outside = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            write_all(&root, &[".git/HEAD", "a/old.rs", "a/both.rs"]);
            std::fs::write(root.join("a/.gitignore"), "new.rs\n").unwrap();
            let state = state_with_known_files(&root, WatchMode::Recursive);
            assert!(state.filter.gitignore.is_ignored(&root.join("a/new.rs"), false));
            write_all(outside.path(), &["next/new.rs", "next/both.rs"]);
            std::fs::rename(root.join("a"), outside.path().join("a")).unwrap();
            std::fs::rename(outside.path().join("next"), root.join("a")).unwrap();
            let mode = |i: usize| [[RenameMode::Any; 2], [RenameMode::From, RenameMode::To]][style][i];
            let events = [0, 1].map(|i| ev(EventKind::Modify(ModifyKind::Name(mode(i))), vec![root.join("a")]));
            let batch = delivered(&state, &events);
            assert!(batch.created.contains(&root.join("a/new.rs")), "{style}: {batch:?}");
            assert_eq!(batch.removed, vec![root.join("a/.gitignore"), root.join("a/old.rs")], "{style}");
        }
    }

    #[test]
    fn ignored_subtree_arrivals_and_removals_stay_out_of_worktree_events() {
        for polled in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            for dir in [".git/info", "local", "pkg/gen"] {
                std::fs::create_dir_all(root.join(dir)).unwrap();
            }
            std::fs::write(root.join(".git/info/exclude"), "local/\n").unwrap();
            std::fs::write(root.join("pkg/.gitignore"), "gen/\n").unwrap();
            let state = quiet_directory_state(&root, polled);
            state.watch_tree(&root, false, &mut FsBatch::default());

            let subtrees = [("local/new", false), ("pkg/gen/new", false), ("pkg/gen/generated-sources", true)];
            for (dir, generated) in subtrees {
                let subtree = root.join(dir);
                let inner = subtree.join("inner");
                let file = inner.join("Widget.rs");
                let modified = inner.join("Modified.rs");
                std::fs::create_dir_all(&inner).unwrap();
                std::fs::write(&file, "struct Widget;").unwrap();
                std::fs::write(&modified, "struct Modified;").unwrap();
                // Widget predates its watch. The OS reported the other file as modified.
                let (mut batch, dirs) = state.filter.batch_detailed(&[
                    ev(EventKind::Create(CreateKind::Folder), vec![subtree.clone()]),
                    ev(EventKind::Modify(ModifyKind::Any), vec![modified.clone()]),
                ]);
                state.update_watches(&mut batch, &dirs);
                assert_eq!(batch.ignored, vec![subtree.clone(), inner.clone(), modified.clone(), file.clone()]);
                assert_eq!(batch.ignored_changes.created, vec![file]);
                if generated {
                    assert_eq!(batch.generated.modified, vec![modified]);
                    assert!(batch.ignored_changes.modified.is_empty());
                } else {
                    assert_eq!(batch.ignored_changes.modified, vec![modified]);
                }
                assert!(batch.created.is_empty() && batch.modified.is_empty() && batch.removed.is_empty());
                assert!(state.watched.lock().contains(&inner), "polled={polled}, {dir}");

                let later = inner.join("Later.rs");
                std::fs::write(&later, "struct Later;").unwrap();
                let batch = state.filter.batch(&[ev(EventKind::Create(CreateKind::File), vec![later.clone()])]);
                assert_eq!(batch.ignored, vec![later.clone()]);
                assert!(batch.created.is_empty() && batch.modified.is_empty() && batch.removed.is_empty());
                std::fs::remove_file(&later).unwrap();
                let batch = state.filter.batch(&[ev(EventKind::Remove(RemoveKind::File), vec![later.clone()])]);
                assert_eq!(batch.ignored, vec![later]);
                assert!(batch.created.is_empty() && batch.modified.is_empty() && batch.removed.is_empty());

                std::fs::remove_dir_all(&subtree).unwrap();
                let (mut batch, dirs) =
                    state.filter.batch_detailed(&[ev(EventKind::Remove(RemoveKind::Folder), vec![subtree.clone()])]);
                state.update_watches(&mut batch, &dirs);
                assert_eq!(batch.ignored, vec![subtree.clone()]);
                assert!(batch.created.is_empty() && batch.modified.is_empty() && batch.removed.is_empty());
                assert!(!state.watched.lock().iter().any(|p| p.starts_with(&subtree)));
            }

            // A directory-only ignore must still match after metadata is gone.
            std::fs::remove_dir_all(root.join("local")).unwrap();
            let (mut batch, dirs) =
                state.filter.batch_detailed(&[ev(EventKind::Remove(RemoveKind::Folder), vec![root.join("local")])]);
            state.update_watches(&mut batch, &dirs);
            assert_eq!(batch.ignored, vec![root.join("local")]);
            assert!(!state.watched.lock().contains(&root.join("local")));
        }
    }

    #[test]
    fn new_directory_scan_keeps_nested_ignored_files_out_of_worktree_events() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let state = quiet_directory_state(&root, false);
        state.watch_tree(&root, false, &mut FsBatch::default());
        for dir in ["incoming/gen/deep", "incoming/deps/dep"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        for (file, contents) in [
            ("incoming/.gitignore", "gen/\n"),
            ("incoming/gen/deep/Widget.rs", "struct Widget;"),
            ("incoming/deps/dep/Hidden.rs", "struct Hidden;"),
            ("incoming/Visible.rs", "struct Visible;"),
        ] {
            std::fs::write(root.join(file), contents).unwrap();
        }
        let (mut batch, dirs) =
            state.filter.batch_detailed(&[ev(EventKind::Create(CreateKind::Folder), vec![root.join("incoming")])]);
        state.update_watches(&mut batch, &dirs);
        assert_eq!(
            batch.created,
            vec![root.join("incoming"), root.join("incoming/.gitignore"), root.join("incoming/Visible.rs")]
        );
        assert_eq!(
            batch.ignored,
            vec![root.join("incoming/gen"), root.join("incoming/gen/deep"), root.join("incoming/gen/deep/Widget.rs"),]
        );
        assert!(state.watched.lock().contains(&root.join("incoming/gen/deep")));
        assert!(!state.watched.lock().iter().any(|p| p.starts_with(root.join("incoming/deps"))));
    }

    fn start_limited<const ALLOWED: usize>(root: &Path, batches: Arc<Mutex<Vec<FsBatch>>>) -> IdeResult<Inner> {
        let emit: Emit = Arc::new(move |b: &FsBatch| batches.lock().push(b.clone()));
        let filter = EventFilter::new(root.to_path_buf(), &[]);
        Watcher::start_queued::<LimitedWatcher<ALLOWED>>(
            root,
            filter,
            emit,
            WatchMode::PerDirectory,
            Default::default(),
        )
    }

    #[test]
    fn a_watch_refused_for_the_limit_fails_the_start_with_a_hint() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for d in ["a/b", "c"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        // On the last of its 4 directories, and on the root: either way part
        // of the tree would go unwatched, so the caller polls it instead.
        for result in [start_limited::<3>(&root, Arc::default()), start_limited::<0>(&root, Arc::default())] {
            let Err(e) = result else { panic!("started with part of the tree unwatched") };
            assert!(e.message.starts_with("cannot watch "), "{}", e.message);
            assert!(e.message.contains("fs.inotify.max_user_watches"), "{}", e.message);
        }
    }

    #[test]
    fn other_watch_errors_skip_only_that_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for d in ["a/locked/x", "c"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        let inner = start_limited::<{ usize::MAX }>(&root, Arc::default()).unwrap();
        // root, a, c
        assert_eq!(inner.state.watched.lock().len(), 3);
    }

    #[test]
    fn a_watch_refused_for_the_limit_after_start_polls_the_whole_tree() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let dirs = SYNC_WATCH_BUDGET + 40;
        for i in 0..dirs {
            std::fs::create_dir_all(root.join(format!("d{i:03}"))).unwrap();
        }
        let batches: Arc<Mutex<Vec<FsBatch>>> = Arc::default();
        // Runs out while the rest of the tree is watched in the background.
        let inner = start_limited::<{ SYNC_WATCH_BUDGET + 10 }>(&root, batches.clone()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while inner.state.watched.lock().len() < dirs + 1 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(inner.state.watched.lock().len(), dirs + 1);
        for i in [0, dirs - 1] {
            let file = root.join(format!("d{i:03}/f.rs"));
            std::fs::write(&file, "x").unwrap();
            assert!(wait_for(&batches, |b| all_paths(b).contains(&file)), "{file:?}");
        }
    }

    #[test]
    fn a_new_directory_refused_for_the_limit_still_reports_its_contents() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for d in ["a", "c"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        let batches: Arc<Mutex<Vec<FsBatch>>> = Arc::default();
        // root, a, c: started with the last watch the OS had.
        let inner = start_limited::<3>(&root, batches.clone()).unwrap();
        let file = root.join("new/inner/g.rs");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "x").unwrap();
        let created = Event::new(EventKind::Create(notify::event::CreateKind::Folder)).add_path(root.join("new"));
        inner.state.enqueue(created);
        // Written before polling took over, so the poller never reports it.
        assert!(wait_for(&batches, |b| all_paths(b).contains(&file)), "{:?}", batches.lock());
        // root, a, c, new, new/inner
        assert_eq!(inner.state.watched.lock().len(), 5);
    }

    #[test]
    fn a_pathless_overflow_event_reaches_the_batch() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let batches: Arc<Mutex<Vec<FsBatch>>> = Arc::default();
        let inner = start_limited::<1>(&root, batches.clone()).unwrap();
        // inotify's Q_OVERFLOW: no path, only the flag.
        inner.state.enqueue(Event::new(EventKind::Other).set_flag(notify::event::Flag::Rescan));
        assert!(wait_for(&batches, |b| b.iter().any(|b| b.rescan.is_some())), "{:?}", batches.lock());
    }

    /// Calls made to a [`RecordingWatcher`], by watched path.
    static WATCH_CALLS: Mutex<Vec<(PathBuf, &'static str)>> = parking_lot::const_mutex(Vec::new());

    /// A native watcher that records `watch` / `unwatch` and reports no events. A root
    /// named `refuses` cannot be watched again, like a directory that became unreadable.
    struct RecordingWatcher;

    impl notify::Watcher for RecordingWatcher {
        fn new<F: notify::EventHandler>(_: F, _: notify::Config) -> notify::Result<Self> {
            Ok(Self)
        }

        fn watch(&mut self, path: &Path, _: RecursiveMode) -> notify::Result<()> {
            let mut calls = WATCH_CALLS.lock();
            let refused = path.ends_with("refuses") && calls.iter().any(|(p, call)| p == path && *call == "watch");
            calls.push((path.to_path_buf(), "watch"));
            if refused {
                return Err(notify::Error::io(std::io::ErrorKind::PermissionDenied.into()).add_path(path.into()));
            }
            Ok(())
        }

        fn unwatch(&mut self, path: &Path) -> notify::Result<()> {
            WATCH_CALLS.lock().push((path.to_path_buf(), "unwatch"));
            Ok(())
        }

        fn kind() -> WatcherKind {
            WatcherKind::ReadDirectoryChangesWatcher
        }
    }

    fn watch_calls(root: &Path) -> Vec<&'static str> {
        WATCH_CALLS.lock().iter().filter(|(p, _)| p == root).map(|(_, call)| *call).collect()
    }

    fn start_recording(root: &Path, mode: WatchMode, batches: Arc<Mutex<Vec<FsBatch>>>) -> Inner {
        let emit: Emit = Arc::new(move |b: &FsBatch| batches.lock().push(b.clone()));
        let filter = EventFilter::new(root.to_path_buf(), &[]);
        Watcher::start_queued::<RecordingWatcher>(root, filter, emit, mode, Default::default()).unwrap()
    }

    /// What ReadDirectoryChangesW reports before it ends a watch (a fatal read error, a failed rearm).
    fn fail_watch(inner: &Inner) {
        let mut handler = event_handler(Arc::downgrade(&inner.state), false);
        handler(Err(notify::Error::io(std::io::Error::other("read failed"))));
    }

    #[test]
    fn a_watcher_error_watches_the_root_again_and_rescans() {
        for mode in [WatchMode::Recursive, WatchMode::Flat] {
            let tmp = tempfile::tempdir().unwrap();
            let root = dunce::canonicalize(tmp.path()).unwrap();
            let batches: Arc<Mutex<Vec<FsBatch>>> = Arc::default();
            let inner = start_recording(&root, mode, batches.clone());
            fail_watch(&inner);
            assert!(wait_for(&batches, |b| b.iter().any(|b| b.rescan.is_some())), "{mode:?}: {:?}", batches.lock());
            assert_eq!(watch_calls(&root), ["watch", "unwatch", "watch"], "{mode:?}");
            assert!(inner.state.watched.lock().contains(&root), "{mode:?}");
            assert!(inner.state.exhausted.lock().is_none(), "{mode:?}");
        }
    }

    #[test]
    fn per_directory_watcher_errors_keep_the_watches() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        let batches: Arc<Mutex<Vec<FsBatch>>> = Arc::default();
        let inner = start_recording(&root, WatchMode::PerDirectory, batches.clone());
        fail_watch(&inner);
        std::thread::sleep(DEBOUNCE * 3);
        assert!(batches.lock().is_empty(), "{:?}", batches.lock());
        assert_eq!(watch_calls(&root), ["watch"]);
    }

    #[test]
    fn a_root_that_cannot_be_watched_again_is_reported() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap().join("refuses");
        std::fs::create_dir(&root).unwrap();
        let batches: Arc<Mutex<Vec<FsBatch>>> = Arc::default();
        let inner = start_recording(&root, WatchMode::Recursive, batches.clone());
        fail_watch(&inner);
        assert!(wait_for(&batches, |b| b.iter().any(|b| b.rescan.is_some())), "{:?}", batches.lock());
        let reason = inner.state.exhausted.lock().clone().expect("a silent tree must be reported");
        assert!(reason.contains("stopped reporting changes"), "{reason}");
        assert!(inner.state.watched.lock().is_empty());
    }

    #[test]
    fn a_watch_that_keeps_failing_is_reported_instead_of_retried() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        let batches: Arc<Mutex<Vec<FsBatch>>> = Arc::default();
        let inner = start_recording(&root, WatchMode::Recursive, batches.clone());
        for failures in 1..=MAX_REWATCHES + 1 {
            fail_watch(&inner);
            assert!(wait_for(&batches, |b| b.len() == failures), "{:?}", batches.lock());
        }
        let watches = watch_calls(&root).into_iter().filter(|call| *call == "watch").count();
        assert_eq!(watches, 1 + MAX_REWATCHES);
        assert!(inner.state.exhausted.lock().is_some());
    }

    /// The fallback used when the OS watcher cannot start.
    fn polling_watcher(root: &Path, excludes: Vec<String>, batches: Arc<Mutex<Vec<FsBatch>>>) -> Watcher {
        let filter = EventFilter::new(root.to_path_buf(), &excludes);
        let (excludes, rules) = (filter.excludes.clone(), filter.gitignore.clone());
        let emit: Emit = Arc::new(move |b: &FsBatch| batches.lock().push(b.clone()));
        let inner = Watcher::start_polling(root, filter, emit, WatchMode::default()).unwrap();
        Watcher { root: root.to_path_buf(), inner, excludes, rules, polling: Some("cannot start file watcher".into()) }
    }

    #[test]
    fn polling_skips_excluded_dirs_and_follows_new_ones() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for d in ["src/a", "node_modules/x"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        let batches: Arc<Mutex<Vec<FsBatch>>> = Arc::default();
        let watcher = polling_watcher(&root, vec!["**/node_modules".into()], batches.clone());
        // root, src, src/a
        assert_eq!(watcher.watch_count(), 3);

        std::fs::write(root.join("node_modules/x/z.js"), "x").unwrap();
        std::fs::write(root.join("src/a/f.rs"), "x").unwrap();
        std::fs::create_dir_all(root.join("src/new/inner")).unwrap();
        std::fs::write(root.join("src/new/inner/g.rs"), "x").unwrap();
        assert!(
            wait_for(&batches, |b| {
                let paths = all_paths(b);
                paths.contains(&root.join("src/a/f.rs")) && paths.contains(&root.join("src/new/inner/g.rs"))
            }),
            "{:?}",
            batches.lock()
        );
        let paths = all_paths(&batches.lock());
        assert!(!paths.iter().any(|p| p.starts_with(root.join("node_modules"))), "{paths:?}");
        // Folders whose entries changed aren't reported as modified, as with inotify.
        assert!(!paths.contains(&root.join("src")) && !paths.contains(&root.join("src/a")), "{paths:?}");
        assert_eq!(watcher.watch_count(), 5);

        // Later writes inside a new folder are seen through its own poll.
        std::fs::write(root.join("src/new/inner/h.rs"), "x").unwrap();
        assert!(wait_for(&batches, |b| all_paths(b).contains(&root.join("src/new/inner/h.rs"))));
    }

    #[test]
    fn ordinary_watcher_errors_keep_the_bare_message() {
        let other = notify::Error::io(std::io::Error::other("no space left"));
        assert_eq!(
            watcher_error("cannot start file watcher", other).message,
            "cannot start file watcher: no space left"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn inotify_limits_get_a_sysctl_hint() {
        let emfile = notify::Error::io(std::io::Error::from_raw_os_error(24));
        let msg = watcher_error("cannot start file watcher", emfile).message;
        assert!(msg.contains("os error 24"), "{msg}");
        assert!(msg.contains("max_user_instances"), "{msg}");
        let enospc = notify::Error::io(std::io::Error::from_raw_os_error(28));
        assert!(watcher_error("cannot watch /proj", enospc).message.contains("max_user_watches"));
        let max_files = notify::Error::new(ErrorKind::MaxFilesWatch);
        assert!(watcher_error("cannot watch /proj", max_files).message.contains("max_user_watches"));
        let other = notify::Error::io(std::io::Error::from_raw_os_error(13));
        assert!(!watcher_error("cannot start file watcher", other).message.contains("inotify"));
    }

    /// #1915: a watch refused mid-tree must not stay silent — the limit is
    /// reported through `unwatched_reason` so the UI can warn like the
    /// polling fallback does.
    #[test]
    fn unwatched_reason_reports_the_watch_limit() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        // Past startup: a limit hit while the project opens fails the start instead.
        for i in 0..SYNC_WATCH_BUDGET + 4 {
            std::fs::create_dir_all(root.join(format!("d{i:03}"))).unwrap();
        }
        let filter = EventFilter::new(root.clone(), &[]);
        let (excludes, rules) = (filter.excludes.clone(), filter.gitignore.clone());
        let (tx, _rx) = std::sync::mpsc::channel::<FsBatch>();
        let emit: Emit = Arc::new(move |b| {
            let _ = tx.send(b.clone());
        });
        let inner = Watcher::start_queued::<LimitedWatcher<{ SYNC_WATCH_BUDGET + 2 }>>(
            &root,
            filter,
            emit,
            WatchMode::PerDirectory,
            notify::Config::default(),
        )
        .unwrap();
        let watcher = Watcher { root: root.clone(), inner, excludes, rules, polling: None };
        assert!(watcher.polling().is_none(), "the OS watcher did start");
        let deadline = Instant::now() + Duration::from_secs(10);
        while watcher.unwatched_reason().is_none() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        let reason = watcher.unwatched_reason().expect("watch limit must be reported");
        assert!(reason.contains("max_user_watches"), "{reason}");
        assert!(reason.contains("cannot watch"), "{reason}");
    }

    /// The project callback upgrades `Weak<Watcher>` on the debounce thread. If
    /// that temporary `Arc` is the last strong ref, `Watcher` is dropped there
    /// and `Drop for Inner` must not join the current thread.
    #[test]
    fn dropping_the_last_watcher_on_the_callback_thread_does_not_join_itself() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::write(root.join("changed.rs"), "fn main() {}\n").unwrap();

        let weak = Arc::new(std::sync::OnceLock::<Weak<Watcher>>::new());
        let (holding_tx, holding_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let release_rx = Mutex::new(release_rx);
        let finished = Arc::new(AtomicBool::new(false));
        let panicked = Arc::new(AtomicBool::new(false));
        let entered = Arc::new(AtomicBool::new(false));

        let watcher = {
            let weak = weak.clone();
            let finished = finished.clone();
            let panicked = panicked.clone();
            let entered = entered.clone();
            Arc::new(
                Watcher::start(
                    &root,
                    vec![],
                    Arc::new(ide_core::NullSink),
                    Box::new(move |_| {
                        if entered.swap(true, Ordering::SeqCst) {
                            return;
                        }
                        let held = weak.get().and_then(Weak::upgrade).expect("watcher still alive");
                        holding_tx.send(()).expect("test waits for the callback");
                        release_rx.lock().recv().expect("test drops the owner first");
                        let drop_held = std::panic::AssertUnwindSafe(|| drop(held));
                        if std::panic::catch_unwind(drop_held).is_err() {
                            panicked.store(true, Ordering::SeqCst);
                        }
                        finished.store(true, Ordering::SeqCst);
                    }),
                )
                .unwrap(),
            )
        };
        weak.set(Arc::downgrade(&watcher)).unwrap();
        watcher.report(&[], &[root.join("changed.rs")], &[]);

        holding_rx.recv_timeout(Duration::from_secs(10)).expect("callback holds the upgraded Watcher");
        drop(watcher);
        release_tx.send(()).unwrap();

        let deadline = Instant::now() + Duration::from_secs(10);
        while !finished.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(finished.load(Ordering::SeqCst), "callback thread must finish after dropping the last Watcher");
        assert!(!panicked.load(Ordering::SeqCst), "dropping Watcher on its own thread must not panic");
    }
}

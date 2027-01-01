//! Working tree status via gitoxide (parallel index refresh + dirwalk).

use crate::repo::{gx, to_string};
use crate::{ChangeKind, FileStatus, Repo};
use gix::status::index_worktree::Item as WtItem;
use gix::status::plumbing::index_as_worktree::{Change as WtChange, EntryStatus};
use ide_core::error::ErrorKind;
use ide_core::ignored::IgnoredNames;
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, Weak};
use std::time::{Duration, SystemTime};

#[derive(Default)]
struct Entry {
    staged: Option<ChangeKind>,
    unstaged: Option<ChangeKind>,
    renamed_from: Option<String>,
    staged_version: Option<String>,
}

const CANCEL_POLL: Duration = Duration::from_millis(10);

/// Process-wide worker-slot budget for full-tree `gix` status scans.
///
/// On local macOS volumes, parallel `lstat` calls beyond six workers saturate the VFS lock
/// and worsen both CPU and wall time; on other platforms oversubscribing beyond the CPU count
/// causes the same contention when multi-repo snapshots and `vcs_status` overlap.
struct StatusBudget {
    total: usize,
    state: Mutex<BudgetState>,
    available: Condvar,
}

struct BudgetState {
    free: usize,
    waiters: usize,
}

struct StatusLease<'a> {
    budget: &'a StatusBudget,
    slots: usize,
    stat_workers: usize,
}

impl Drop for StatusLease<'_> {
    fn drop(&mut self) {
        let mut state = self.budget.state.lock().unwrap_or_else(|p| p.into_inner());
        state.free += self.slots;
        self.budget.available.notify_all();
    }
}

impl StatusBudget {
    fn new() -> Self {
        let cores = std::thread::available_parallelism().map_or(4, std::num::NonZeroUsize::get);
        #[cfg(target_os = "macos")]
        let total = cores.clamp(1, 6);
        #[cfg(not(target_os = "macos"))]
        let total = cores.clamp(1, 12);
        Self::with_total(total)
    }

    fn with_total(total: usize) -> Self {
        let total = total.max(1);
        Self { total, state: Mutex::new(BudgetState { free: total, waiters: 0 }), available: Condvar::new() }
    }

    /// Leases worker slots for a full-tree `gix` status scan.
    ///
    /// Each full scan runs one `dirwalk` thread alongside its `index_as_worktree` stat workers,
    /// so at least `min(total, 2)` slots are held per concurrent scan when `total >= 2`. A solo
    /// caller receives the full budget (preserving single-repo interactive speed); overlapping
    /// scans split slots fairly so total active VFS threads stay bounded by `total`.
    fn acquire(&self, desired_stat_workers: usize, cancel: Option<&CancellationToken>) -> IdeResult<StatusLease<'_>> {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(IdeError::cancelled());
        }
        let min_slots = self.total.min(2);
        // Reserve 1 slot for `dirwalk` plus `desired_stat_workers` when sharing, capped at `total`.
        let desired_slots = desired_stat_workers.saturating_add(1).clamp(min_slots, self.total);
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        state.waiters += 1;
        while state.free < min_slots {
            if cancel.is_some_and(CancellationToken::is_cancelled) {
                state.waiters -= 1;
                return Err(IdeError::cancelled());
            }
            state = if cancel.is_some() {
                self.available.wait_timeout(state, CANCEL_POLL).unwrap_or_else(|p| p.into_inner()).0
            } else {
                self.available.wait(state).unwrap_or_else(|p| p.into_inner())
            };
        }
        state.waiters -= 1;
        let share = (state.free / (state.waiters + 1)).max(min_slots);
        let slots = desired_slots.min(share).clamp(min_slots, state.free);
        state.free -= slots;
        // A solo caller holding the entire budget keeps the full `total` stat worker limit
        // (matching the single-repo 6-worker cap on macOS); shared callers account for their
        // `dirwalk` thread (`slots - 1`, at least 1).
        let stat_workers = if slots == self.total {
            desired_stat_workers.clamp(1, self.total)
        } else {
            slots.saturating_sub(1).max(1)
        };
        Ok(StatusLease { budget: self, slots, stat_workers })
    }
}

static STATUS_BUDGET: LazyLock<StatusBudget> = LazyLock::new(StatusBudget::new);

enum CancelAction {
    Flag(Weak<AtomicBool>),
    ReleaseRun { active: Weak<AtomicBool>, run: Weak<ActiveRun> },
}

/// Bridges `CancellationToken`s to `gix::status` interrupt flags and shared flight waiters.
/// One lazy background thread sleeps indefinitely when no cancellable scans are active.
struct CancelBridge {
    entries: Mutex<Vec<(CancellationToken, CancelAction)>>,
    wake: Condvar,
}

impl CancelBridge {
    fn get() -> &'static Arc<Self> {
        static BRIDGE: LazyLock<Arc<CancelBridge>> = LazyLock::new(|| {
            let bridge = Arc::new(CancelBridge { entries: Mutex::new(Vec::new()), wake: Condvar::new() });
            let worker = bridge.clone();
            let _ = std::thread::Builder::new().name("openidea-vcs-cancel".into()).spawn(move || {
                loop {
                    let mut list = worker.entries.lock().unwrap_or_else(|p| p.into_inner());
                    while list.is_empty() {
                        list = worker.wake.wait(list).unwrap_or_else(|p| p.into_inner());
                    }
                    list.retain(|(token, action)| match action {
                        CancelAction::Flag(weak) => match weak.upgrade() {
                            Some(flag) => {
                                if token.is_cancelled() {
                                    flag.store(true, Ordering::Release);
                                    false
                                } else {
                                    true
                                }
                            }
                            None => false,
                        },
                        CancelAction::ReleaseRun { active, run } => match (active.upgrade(), run.upgrade()) {
                            (Some(_), Some(run)) => {
                                if token.is_cancelled() {
                                    run.release_waiter();
                                    false
                                } else {
                                    true
                                }
                            }
                            _ => false,
                        },
                    });
                    if list.is_empty() {
                        continue;
                    }
                    let _ = worker.wake.wait_timeout(list, CANCEL_POLL).unwrap_or_else(|p| p.into_inner());
                }
            });
            bridge
        });
        &BRIDGE
    }

    fn register_flag(token: &CancellationToken) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(token.is_cancelled()));
        if !token.is_cancelled() {
            let bridge = Self::get();
            let mut list = bridge.entries.lock().unwrap_or_else(|p| p.into_inner());
            list.push((token.clone(), CancelAction::Flag(Arc::downgrade(&flag))));
            bridge.wake.notify_one();
        }
        flag
    }

    fn register_leader(token: &CancellationToken, run: &Arc<ActiveRun>) -> Arc<AtomicBool> {
        let active = Arc::new(AtomicBool::new(true));
        if token.is_cancelled() {
            run.release_waiter();
        } else {
            let bridge = Self::get();
            let mut list = bridge.entries.lock().unwrap_or_else(|p| p.into_inner());
            list.push((
                token.clone(),
                CancelAction::ReleaseRun { active: Arc::downgrade(&active), run: Arc::downgrade(run) },
            ));
            bridge.wake.notify_one();
        }
        active
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct StatusFlightKey {
    git_dir: PathBuf,
    ignored: IgnoredNames,
    cli_status: bool,
    execution_allowed: bool,
}

struct ActiveRun {
    live_waiters: AtomicUsize,
    cancellable: bool,
    cancel: CancellationToken,
    result: Mutex<Option<IdeResult<Vec<FileStatus>>>>,
}

impl ActiveRun {
    fn new(waiters: usize, cancellable: bool) -> Arc<Self> {
        Arc::new(Self {
            live_waiters: AtomicUsize::new(waiters),
            cancellable,
            cancel: CancellationToken::new(),
            result: Mutex::new(None),
        })
    }

    fn release_waiter(&self) {
        if self.live_waiters.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.cancel.cancel();
        }
    }
}

struct QueuedBatch {
    waiters: usize,
    all_cancellable: bool,
    promoted: Option<Arc<ActiveRun>>,
}

struct RepoFlightState {
    active: Option<Arc<ActiveRun>>,
    queued: Option<Arc<Mutex<QueuedBatch>>>,
}

struct RepoFlight {
    state: Mutex<RepoFlightState>,
    changed: Condvar,
}

impl RepoFlight {
    fn new() -> Self {
        Self { state: Mutex::new(RepoFlightState { active: None, queued: None }), changed: Condvar::new() }
    }
}

struct LeaderGuard<'a> {
    flight: &'a RepoFlight,
    run: &'a Arc<ActiveRun>,
    finished: bool,
}

impl Drop for LeaderGuard<'_> {
    fn drop(&mut self) {
        if !self.finished {
            let mut res = self.run.result.lock().unwrap_or_else(|p| p.into_inner());
            if res.is_none() {
                *res = Some(Err(IdeError::internal("git status aborted unexpectedly")));
            }
        }
        let mut state = self.flight.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.active.as_ref().is_some_and(|a| Arc::ptr_eq(a, self.run)) {
            state.active = None;
        }
        self.flight.changed.notify_all();
    }
}

/// Linearizable per-repository coalescing for full `status()` scans.
///
/// A caller arriving while a scan is already in flight never joins the older scan (which may
/// have started before recent edits). Instead, overlapping arrivals coalesce into a single
/// queued follow-up scan that begins strictly after all of them entered `status()`, keeping
/// every result linearizable while collapsing bursts from concurrent agent tasks and VCS views.
#[derive(Default)]
struct StatusFlights {
    repos: Mutex<HashMap<StatusFlightKey, Weak<RepoFlight>>>,
}

impl StatusFlights {
    fn slot(&self, key: StatusFlightKey) -> Arc<RepoFlight> {
        let mut map = self.repos.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(flight) = map.get(&key).and_then(Weak::upgrade) {
            return flight;
        }
        if map.len() >= 64 {
            map.retain(|_, v| v.strong_count() > 0);
        }
        let flight = Arc::new(RepoFlight::new());
        map.insert(key, Arc::downgrade(&flight));
        flight
    }

    fn run(
        &self,
        key: StatusFlightKey,
        cancel: Option<&CancellationToken>,
        f: impl FnOnce(Option<&CancellationToken>) -> IdeResult<Vec<FileStatus>>,
    ) -> IdeResult<Vec<FileStatus>> {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(IdeError::cancelled());
        }
        let flight = self.slot(key);
        let run = {
            let mut state = flight.state.lock().unwrap_or_else(|p| p.into_inner());
            if state.active.is_none() {
                let run = ActiveRun::new(1, cancel.is_some());
                state.active = Some(run.clone());
                drop(state);
                return Self::execute_leader(&flight, &run, cancel, f);
            }
            // Join (or create) the single queued batch that will start after `active` finishes.
            let batch = state
                .queued
                .get_or_insert_with(|| {
                    Arc::new(Mutex::new(QueuedBatch { waiters: 0, all_cancellable: true, promoted: None }))
                })
                .clone();
            {
                let mut b = batch.lock().unwrap_or_else(|p| p.into_inner());
                b.waiters += 1;
                b.all_cancellable &= cancel.is_some();
            }

            loop {
                if let Some(promoted) = batch.lock().unwrap_or_else(|p| p.into_inner()).promoted.clone() {
                    break promoted;
                }
                if cancel.is_some_and(CancellationToken::is_cancelled) {
                    let mut b = batch.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(promoted) = b.promoted.clone() {
                        drop(b);
                        promoted.release_waiter();
                        return Err(IdeError::cancelled());
                    }
                    b.waiters -= 1;
                    if b.waiters == 0 && state.queued.as_ref().is_some_and(|q| Arc::ptr_eq(q, &batch)) {
                        state.queued = None;
                    }
                    return Err(IdeError::cancelled());
                }
                if state.active.is_none() {
                    let mut b = batch.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(promoted) = b.promoted.clone() {
                        break promoted;
                    }
                    let run = ActiveRun::new(b.waiters, b.all_cancellable);
                    b.promoted = Some(run.clone());
                    drop(b);
                    if state.queued.as_ref().is_some_and(|q| Arc::ptr_eq(q, &batch)) {
                        state.queued = None;
                    }
                    state.active = Some(run.clone());
                    flight.changed.notify_all();
                    drop(state);
                    return Self::execute_leader(&flight, &run, cancel, f);
                }
                state = if cancel.is_some() {
                    flight.changed.wait_timeout(state, CANCEL_POLL).unwrap_or_else(|p| p.into_inner()).0
                } else {
                    flight.changed.wait(state).unwrap_or_else(|p| p.into_inner())
                };
            }
        };

        // Wait for our promoted batch's leader to finish.
        let mut state = flight.state.lock().unwrap_or_else(|p| p.into_inner());
        loop {
            if let Some(result) = run.result.lock().unwrap_or_else(|p| p.into_inner()).clone() {
                if cancel.is_some_and(CancellationToken::is_cancelled) {
                    return Err(IdeError::cancelled());
                }
                return result;
            }
            if cancel.is_some_and(CancellationToken::is_cancelled) {
                run.release_waiter();
                return Err(IdeError::cancelled());
            }
            state = if cancel.is_some() {
                flight.changed.wait_timeout(state, CANCEL_POLL).unwrap_or_else(|p| p.into_inner()).0
            } else {
                flight.changed.wait(state).unwrap_or_else(|p| p.into_inner())
            };
        }
    }

    fn execute_leader(
        flight: &RepoFlight,
        run: &Arc<ActiveRun>,
        caller_cancel: Option<&CancellationToken>,
        f: impl FnOnce(Option<&CancellationToken>) -> IdeResult<Vec<FileStatus>>,
    ) -> IdeResult<Vec<FileStatus>> {
        let _leader_alive =
            if run.cancellable { caller_cancel.map(|token| CancelBridge::register_leader(token, run)) } else { None };
        let mut guard = LeaderGuard { flight, run, finished: false };
        let result = f(run.cancellable.then_some(&run.cancel));
        *run.result.lock().unwrap_or_else(|p| p.into_inner()) = Some(result.clone());
        guard.finished = true;
        drop(guard);
        if caller_cancel.is_some_and(CancellationToken::is_cancelled) { Err(IdeError::cancelled()) } else { result }
    }
}

static STATUS_FLIGHTS: LazyLock<StatusFlights> = LazyLock::new(StatusFlights::default);

pub(crate) fn status(r: &Repo) -> IdeResult<Vec<FileStatus>> {
    status_cancellable(r, None)
}

pub(crate) fn status_cancellable(r: &Repo, cancel: Option<&CancellationToken>) -> IdeResult<Vec<FileStatus>> {
    r.check_valid()?;
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(IdeError::cancelled());
    }
    let ignored = r.ignored.read().unwrap_or_else(|p| p.into_inner()).clone();
    let cli_mode = r.cli_status.load(Ordering::Acquire);
    let key = StatusFlightKey {
        git_dir: r.git_dir.clone(),
        ignored: ignored.clone(),
        cli_status: cli_mode,
        execution_allowed: crate::execution_allowed(),
    };
    STATUS_FLIGHTS.run(key, cancel, |flight_cancel| status_uncached(r, &ignored, cli_mode, flight_cancel))
}

fn status_uncached(
    r: &Repo,
    ignored: &IgnoredNames,
    cli_mode: bool,
    cancel: Option<&CancellationToken>,
) -> IdeResult<Vec<FileStatus>> {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(IdeError::cancelled());
    }
    // gitoxide stops at the first IO error (a directory it may not read), where git warns
    // and lists the rest: git answers then.
    let entries = if cli_mode {
        cli_status_cancellable(r, ignored, cancel)?
    } else {
        gix_status_cancellable(r, ignored, cancel).or_else(|e| {
            if r.is_stale() || e.kind == ErrorKind::Cancelled || cancel.is_some_and(CancellationToken::is_cancelled) {
                return Err(if cancel.is_some_and(CancellationToken::is_cancelled) {
                    IdeError::cancelled()
                } else {
                    e
                });
            }
            tracing::debug!("status via gitoxide failed, asking git: {}", e.message);
            cli_status_cancellable(r, ignored, cancel)
        })?
    };
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(IdeError::cancelled());
    }
    *r.untracked_folders.write().unwrap_or_else(|p| p.into_inner()) = untracked_folders(&entries);
    let (map, conflicts) = entries;
    Ok(drop_line_ending_only(r, collect(r, ignored, map, conflicts), cancel))
}

/// Drops working-tree entries whose only difference from the index is the line endings: their
/// size changed, so `git status` lists them, while `git diff` is empty and `git add` leaves the
/// index untouched, because the clean conversion writes the same text back. The Commit view
/// would offer a change that commits nothing (#9342).
///
/// A candidate is a modified file with a CR in it whose text, with CRLF read as LF, is the
/// index's blob; only those are put to one `git diff --numstat`, which applies the repository's
/// attributes and filters to decide. Without a candidate (the usual case, even with many edits)
/// no process runs. Restricted Mode skips the check, as the comparison runs the clean filters.
fn drop_line_ending_only(r: &Repo, rows: Vec<FileStatus>, cancel: Option<&CancellationToken>) -> Vec<FileStatus> {
    if !crate::execution_allowed() || cancel.is_some_and(CancellationToken::is_cancelled) {
        return rows;
    }
    let candidates = line_ending_candidates(r, &rows);
    if candidates.is_empty() {
        return rows;
    }
    let mut args = vec![
        // The comparison must not refresh and write the index: that write is not ours to the
        // watcher and would schedule another refresh (#4792).
        "-c",
        "diff.autoRefreshIndex=false",
        "--literal-pathspecs",
        "diff",
        "--numstat",
        "-z",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=all",
        "--",
    ];
    args.extend(candidates.iter().map(String::as_str));
    let out = match cancel {
        Some(cancel) => crate::cli::run_raw_env_cancellable(r.root(), &args, None, &read_only(), cancel),
        None => crate::cli::run_raw_env(r.root(), &args, None, &read_only()),
    };
    let out = match out {
        Ok(out) if out.code == Some(0) => out,
        _ => return rows,
    };
    let differs: HashSet<String> = out
        .stdout
        .split(|byte| *byte == 0)
        .filter_map(|record| {
            let text = std::str::from_utf8(record).ok()?;
            let mut fields = text.splitn(3, '\t');
            fields.next()?;
            fields.next()?;
            fields.next().map(str::to_owned)
        })
        .collect();
    rows.into_iter()
        .filter_map(|mut row| {
            if !candidates.contains(&row.rel_path) || differs.contains(&row.rel_path) {
                return Some(row);
            }
            // A partially staged file keeps its staged side; only the worktree side goes.
            row.unstaged = None;
            row.staged.is_some().then_some(row)
        })
        .collect()
}

/// Bound so a long-lived repository cannot keep a fact for every path it has ever modified.
const LINE_ENDING_CACHE_CAP: usize = 4096;
/// A file whose mtime is this recent may still be rewritten in the same timestamp tick.
const STAT_RACY: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, PartialEq, Eq)]
struct LineEndingStat {
    mtime: SystemTime,
    size: u64,
    #[cfg(unix)]
    ctime: (i64, i64),
}

#[derive(Clone)]
struct LineEndingFacts {
    stat: LineEndingStat,
    has_cr: bool,
    /// Hash of the worktree bytes with CRLF read as LF. Set when `has_cr`.
    normalized: Option<gix::ObjectId>,
}

/// Per-path CR flag and normalized hash. The candidate answer is recomputed against the
/// current index entry, so a staged blob change does not need another file read.
#[derive(Default)]
pub(crate) struct LineEndingCache {
    entries: HashMap<String, LineEndingFacts>,
    order: VecDeque<String>,
}

impl LineEndingCache {
    fn get(&self, path: &str, stat: LineEndingStat) -> Option<LineEndingFacts> {
        self.entries.get(path).filter(|facts| facts.stat == stat).cloned()
    }

    fn insert(&mut self, path: String, facts: LineEndingFacts) {
        if self.entries.insert(path.clone(), facts).is_none() {
            self.order.push_back(path);
        }
        while self.entries.len() > LINE_ENDING_CACHE_CAP {
            let Some(old) = self.order.pop_front() else { break };
            self.entries.remove(&old);
        }
    }

    fn remove(&mut self, path: &str) {
        if self.entries.remove(path).is_some() {
            self.order.retain(|kept| kept != path);
        }
    }
}

fn file_stat(meta: &std::fs::Metadata) -> Option<LineEndingStat> {
    Some(LineEndingStat {
        mtime: meta.modified().ok()?,
        size: meta.len(),
        #[cfg(unix)]
        ctime: {
            use std::os::unix::fs::MetadataExt;
            (meta.ctime(), meta.ctime_nsec())
        },
    })
}

fn stat_reliable(stat: LineEndingStat) -> bool {
    SystemTime::now().duration_since(stat.mtime).is_ok_and(|age| age >= STAT_RACY)
}

/// The worktree-modified rows whose file, with CRLF read as LF, hashes to the index entry's blob.
fn line_ending_candidates(r: &Repo, rows: &[FileStatus]) -> HashSet<String> {
    let modified: Vec<&FileStatus> = rows.iter().filter(|f| f.unstaged == Some(ChangeKind::Modified)).collect();
    if modified.is_empty() {
        return HashSet::new();
    }
    let Ok(repo) = r.gix() else { return HashSet::new() };
    let Ok(index) = repo.index_or_empty() else { return HashSet::new() };
    modified
        .into_iter()
        .filter(|row| {
            let Some(entry) = index.entry_by_path_and_stage(
                gix::bstr::BStr::new(row.rel_path.as_bytes()),
                gix::index::entry::Stage::Unconflicted,
            ) else {
                return false;
            };
            if !matches!(entry.mode, gix::index::entry::Mode::FILE | gix::index::entry::Mode::FILE_EXECUTABLE) {
                return false;
            }
            let Some(facts) = line_ending_facts(r, &row.rel_path, entry.id.kind()) else { return false };
            facts.has_cr && facts.normalized == Some(entry.id)
        })
        .map(|row| row.rel_path.clone())
        .collect()
}

fn line_ending_facts(r: &Repo, rel_path: &str, kind: gix::hash::Kind) -> Option<LineEndingFacts> {
    let path = r.root().join(rel_path);
    let meta = std::fs::metadata(&path).ok()?;
    if !meta.is_file() {
        r.line_endings.lock().unwrap_or_else(|p| p.into_inner()).remove(rel_path);
        return None;
    }
    let stat = file_stat(&meta);
    let reliable = stat.filter(|stat| stat_reliable(*stat));
    if let Some(stat) = reliable
        && let Some(facts) = r.line_endings.lock().unwrap_or_else(|p| p.into_inner()).get(rel_path, stat)
    {
        return Some(facts);
    }
    let mut bytes = read_for_line_ending(&path).ok()?;
    let has_cr = bytes.contains(&b'\r');
    let normalized = if has_cr {
        Some(gix::objs::compute_hash(kind, gix::objs::Kind::Blob, crlf_to_lf(&mut bytes)).ok()?)
    } else {
        None
    };
    let facts = LineEndingFacts {
        stat: stat.unwrap_or(LineEndingStat {
            mtime: SystemTime::UNIX_EPOCH,
            size: bytes.len() as u64,
            #[cfg(unix)]
            ctime: (0, 0),
        }),
        has_cr,
        normalized,
    };
    let mut cache = r.line_endings.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(stat) = reliable {
        cache.insert(rel_path.to_owned(), LineEndingFacts { stat, ..facts.clone() });
    } else {
        cache.remove(rel_path);
    }
    Some(facts)
}

fn read_for_line_ending(path: &Path) -> std::io::Result<Vec<u8>> {
    #[cfg(test)]
    LINE_ENDING_READS.with(|n| n.set(n.get() + 1));
    std::fs::read(path)
}

// The write cursor never passes the read cursor, so the hash needs no second file-sized buffer.
fn crlf_to_lf(bytes: &mut [u8]) -> &[u8] {
    let mut write = 0;
    for read in 0..bytes.len() {
        let byte = bytes[read];
        if byte == b'\r' && bytes.get(read + 1) == Some(&b'\n') {
            continue;
        }
        bytes[write] = byte;
        write += 1;
    }
    &bytes[..write]
}

/// Git-ignored working-tree entries, with ignored directories reported as one entry each.
pub(crate) fn ignored_files(r: &Repo) -> IdeResult<Vec<FileStatus>> {
    r.check_valid()?;
    let ignored = r.ignored.read().unwrap_or_else(|p| p.into_inner()).clone();
    let overrides = crate::cli::filter_overrides(r.root(), &ide_core::CancellationToken::new())?;
    let mut args: Vec<&str> = overrides.iter().map(String::as_str).collect();
    args.extend([
        "status",
        "--porcelain=v2",
        "-z",
        "--untracked-files=normal",
        "--ignored=matching",
        "--no-renames",
        "--ignore-submodules=all",
    ]);
    let output = crate::cli::run_env(r.root(), &args, None, &read_only())?;
    Ok(output
        .stdout
        .split(|b| *b == 0)
        .filter_map(|record| std::str::from_utf8(record.strip_prefix(b"! ")?).ok())
        .filter(|rel| !rel.is_empty() && !ignored.is_ignored_path(rel))
        .map(|rel| FileStatus {
            path: r.abs_path(rel).into(),
            rel_path: rel.into(),
            staged: None,
            unstaged: Some(ChangeKind::Ignored),
            renamed_from: None,
            dir: rel.ends_with('/'),
            staged_version: None,
        })
        .collect())
}

/// Status of `paths` only (repository-relative, `/`-separated): the dirty-scope refresh.
///
/// A watcher batch touches a few files, and the full status walks the whole tree; git's own
/// pathspec filtering keeps that batch proportional to what changed. An empty list is the
/// full status, so a caller that lost the paths still gets a correct answer.
///
/// Answered in process like the full read: starting `git` for a handful of paths costs more
/// than the status itself (a process is ~180 ms on Windows, where the walk of one path is
/// under 20 ms). Scoped reads leave the index untouched. Restricted Mode keeps asking git
/// with repository clean/process filters disabled. Git also answers when the in-process
/// read fails, as for the full read.
pub(crate) fn status_paths(r: &Repo, paths: &[String]) -> IdeResult<Vec<FileStatus>> {
    status_paths_cancellable(r, paths, None)
}

pub(crate) fn status_paths_cancellable(
    r: &Repo,
    paths: &[String],
    cancel: Option<&CancellationToken>,
) -> IdeResult<Vec<FileStatus>> {
    r.check_valid()?;
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(IdeError::cancelled());
    }
    // Pathspecs always take `/`, and a path that *is* the repository root names everything: both
    // matter, because `Repo::status_paths` hands over paths as the platform spells them.
    let patterns: Vec<String> =
        paths.iter().map(|path| path.replace('\\', "/")).filter(|path| !path.is_empty()).collect();
    if patterns.is_empty() {
        return status_cancellable(r, cancel);
    }
    let ignored = r.ignored.read().unwrap_or_else(|p| p.into_inner()).clone();
    let mut entries = if !crate::execution_allowed() || r.cli_status.load(Ordering::Acquire) {
        cli_status_paths(r, &ignored, &patterns, cancel)?
    } else {
        gix_entries(r, &ignored, &patterns, cancel).or_else(|e| {
            if r.is_stale() || e.kind == ErrorKind::Cancelled || cancel.is_some_and(CancellationToken::is_cancelled) {
                return Err(if cancel.is_some_and(CancellationToken::is_cancelled) {
                    IdeError::cancelled()
                } else {
                    e
                });
            }
            tracing::debug!("scoped status via gitoxide failed, asking git: {}", e.message);
            cli_status_paths(r, &ignored, &patterns, cancel)
        })?
    };
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(IdeError::cancelled());
    }
    fold_into(&r.untracked_folders.read().unwrap_or_else(|p| p.into_inner()), &mut entries);
    let (map, conflicts) = entries;
    Ok(drop_line_ending_only(r, collect(r, &ignored, map, conflicts), cancel))
}

fn collect(
    r: &Repo,
    ignored: &IgnoredNames,
    map: BTreeMap<String, Entry>,
    conflicts: HashSet<String>,
) -> Vec<FileStatus> {
    let mut disk = r.gix().ok().and_then(|repo| DiskSpelling::new(&repo));
    map.into_iter()
        .filter(|(_, e)| e.staged.is_some() || e.unstaged.is_some())
        // Ignored names mean "the IDE treats these as nonexistent": hide their tracked
        // changes too, not just untracked hits above. Conflicts stay visible so merges
        // cannot stall on a file the user cannot see.
        .filter(|(rel, _)| conflicts.contains(rel) || !ignored.is_ignored_path(rel))
        .map(|(rel, mut e)| {
            if conflicts.contains(&rel) {
                e.staged = None;
                e.renamed_from = None;
                e.staged_version = None;
                e.unstaged = Some(ChangeKind::Conflicted);
            }
            let untracked = e.unstaged == Some(ChangeKind::Untracked);
            let path = disk.as_mut().and_then(|disk| disk.spell(r.root(), &rel, untracked));
            FileStatus {
                path: r.abs_path(path.as_deref().unwrap_or(&rel)).into(),
                rel_path: rel,
                staged: e.staged,
                unstaged: e.unstaged,
                renamed_from: e.renamed_from,
                dir: false,
                staged_version: e.staged_version,
            }
        })
        .collect()
}

/// Spells repository paths the way the disk does, so that the tree, tabs and editors (which use
/// the disk's names) find a file's status: after a case-only rename on a disk that ignores case,
/// and for names Git precomposes that the disk holds decomposed.
struct DiskSpelling {
    ignore_case: bool,
    precompose: bool,
    /// Directory → its entries' names by the key Git matches them with.
    dirs: HashMap<PathBuf, HashMap<String, String>>,
}

impl DiskSpelling {
    fn new(repo: &gix::Repository) -> Option<Self> {
        let ignore_case = crate::repo::ignores_case(repo);
        let precompose = crate::repo::precomposes_unicode(repo);
        (ignore_case || precompose).then(|| Self { ignore_case, precompose, dirs: HashMap::new() })
    }

    /// `rel` as spelled on disk, `None` when it already is (or isn't there). Git spells tracked
    /// paths as the index does, and untracked ones as the disk does but precomposed.
    fn spell(&mut self, root: &Path, rel: &str, untracked: bool) -> Option<String> {
        let (ignore_case, precompose) = (self.ignore_case, self.precompose);
        let case_may_differ = ignore_case && !untracked;
        let composition_may_differ = precompose && !rel.is_ascii();
        if !case_may_differ && !composition_may_differ {
            return None;
        }
        let key = |name: &str| {
            let name = if precompose { gix::utils::str::precompose(name.into()) } else { name.into() };
            if ignore_case { name.to_ascii_lowercase() } else { name.into_owned() }
        };
        let mut dir = root.to_path_buf();
        let mut parts: Vec<String> = Vec::new();
        let mut changed = false;
        let mut rest = rel.split('/').filter(|s| !s.is_empty());
        for part in rest.by_ref() {
            let names = self.dirs.entry(dir.clone()).or_insert_with(|| {
                std::fs::read_dir(&dir)
                    .into_iter()
                    .flatten()
                    .flatten()
                    .filter_map(|e| e.file_name().into_string().ok())
                    .map(|name| (key(&name), name))
                    .collect()
            });
            let Some(name) = names.get(&key(part)).cloned() else {
                parts.push(part.to_owned());
                break;
            };
            changed |= name != part;
            dir.push(&name);
            parts.push(name);
        }
        parts.extend(rest.map(str::to_owned));
        changed.then(|| parts.join("/"))
    }
}

type Entries = (BTreeMap<String, Entry>, HashSet<String>);

/// Above this many untracked files a status names their folders instead, as `git status` does by
/// default. A user's home folder that is a repository has millions, more than the UI can hold.
const UNTRACKED_LIMIT: usize = if cfg!(test) { 300 } else { 50_000 };

fn too_many_untracked(entries: &Entries) -> bool {
    entries.0.values().filter(|e| e.unstaged == Some(ChangeKind::Untracked)).count() > UNTRACKED_LIMIT
}

/// The untracked folders (`dir/`) that stand for the files below them.
fn untracked_folders(entries: &Entries) -> Vec<String> {
    let folder = |(path, e): (&String, &Entry)| {
        (e.unstaged == Some(ChangeKind::Untracked) && path.ends_with('/')).then(|| path.clone())
    };
    entries.0.iter().filter_map(folder).collect()
}

/// A scoped read lists files below folders the last full status named as a whole: the folder
/// stays the entry for them.
fn fold_into(folders: &[String], entries: &mut Entries) {
    if folders.is_empty() {
        return;
    }
    let mut found = HashSet::new();
    entries.0.retain(|path, e| {
        let folder = folders.iter().find(|f| path.starts_with(f.as_str()) && path.len() > f.len());
        match folder {
            Some(folder) if e.unstaged == Some(ChangeKind::Untracked) && e.staged.is_none() => {
                found.insert(folder.clone());
                false
            }
            _ => true,
        }
    });
    for folder in found {
        entries.0.entry(folder).or_default().unstaged = Some(ChangeKind::Untracked);
    }
}

/// How a staged deletion and addition pair up into the rename status reports as `renamed_from`.
pub(crate) fn staged_renames() -> gix::status::tree_index::TrackRenames {
    gix::status::tree_index::TrackRenames::Given(gix::diff::Rewrites::default())
}

/// Stat checks for a work tree on a network share: mtime and size only.
///
/// A share's index is usually written by git on the server too, whose inode, owner and change
/// time never match what Windows reports for the same file (inode 0, creation time). Every
/// tracked file would then fail the stat check and be read in full to compare its content,
/// over the network, on each status; and the index written back would fail the same way for
/// git on the server.
const NETWORK_STAT_CONFIG: [(&str, &str); 2] = [("core.checkStat", "minimal"), ("core.trustCTime", "false")];

fn on_network(r: &Repo) -> bool {
    ide_core::network_path::is_network_path(r.root())
}

// The path alone cannot distinguish a mounted share from a local volume on macOS.
#[cfg(target_os = "macos")]
fn local_volume(root: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(path) = std::ffi::CString::new(root.as_os_str().as_bytes()) else { return false };
    let mut info = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: path is NUL-terminated and statfs initializes info on success.
    unsafe {
        libc::statfs(path.as_ptr(), info.as_mut_ptr()) == 0 && info.assume_init().f_flags & libc::MNT_LOCAL as u32 != 0
    }
}

#[cfg(test)]
fn gix_status(r: &Repo, ignored: &IgnoredNames) -> IdeResult<Entries> {
    gix_status_cancellable(r, ignored, None)
}

fn gix_status_cancellable(r: &Repo, ignored: &IgnoredNames, cancel: Option<&CancellationToken>) -> IdeResult<Entries> {
    gix_entries(r, ignored, &[], cancel)
}

/// Index↔working tree and tree↔index changes, limited to `patterns` (all paths when empty).
fn gix_entries(
    r: &Repo,
    ignored: &IgnoredNames,
    patterns: &[String],
    cancel: Option<&CancellationToken>,
) -> IdeResult<Entries> {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(IdeError::cancelled());
    }
    let mut repo = r.gix()?;
    if on_network(r) {
        use gix::config::tree::{Core, Key};
        let mut config = repo.config_snapshot_mut();
        let keys: [&'static dyn Key; 2] = [&Core::CHECK_STAT, &Core::TRUST_C_TIME];
        for (key, (_, value)) in keys.into_iter().zip(NETWORK_STAT_CONFIG) {
            if let Err(e) = config.set_value(key, value) {
                tracing::debug!("{}: {e}", key.logical_name());
            }
        }
        config.commit().map_err(gx)?;
    }
    let mut map: BTreeMap<String, Entry> = BTreeMap::new();
    let mut conflicts: HashSet<String> = HashSet::new();
    let mut untracked = 0;
    #[cfg(windows)]
    let mut junctions = behind_junctions(r, patterns);

    // Stamp before status can read the index: stamping after the load could capture
    // an external `git switch`, `add` or commit's new index and allow the stale
    // snapshot to overwrite it. A change between the stamp and the read only skips
    // one stat refresh, which is safe.
    let index_path = repo.index_path();
    let writeback_stamp = patterns.is_empty().then(|| crate::index_writes::stamp(&index_path));
    let mut platform = repo
        .status(gix::progress::Discard)
        .map_err(gx)?
        .untracked_files(gix::status::UntrackedFiles::Files)
        .index_worktree_rewrites(None)
        .index_worktree_submodules(gix::status::Submodule::AsConfigured { check_dirty: true })
        .tree_index_track_renames(staged_renames());

    // Keep the interrupt flag alive for the whole `iter` lifetime so `CancelBridge` can stop
    // in-flight `gix_status::dirwalk` and `gitoxide.in_parallel` threads promptly.
    let _interrupt_flag = cancel.map(CancelBridge::register_flag);
    if let Some(flag) = &_interrupt_flag {
        platform = platform.should_interrupt_owned(flag.clone());
    }

    // Bound total full-tree `gix` stat workers across the entire process so overlapping
    // multi-repo snapshots and `vcs_status` scans do not saturate the OS VFS lock.
    // Scoped pathspec reads stay fast and never queue behind a full-tree scan.
    let _budget_lease = if patterns.is_empty() {
        let index = repo.index_or_empty().map_err(gx)?;
        let entries = index.entries().len();
        let available = std::thread::available_parallelism().map_or(4, std::num::NonZeroUsize::get);
        // `gix-status` chunks work at 500 entries per worker; small repos only need 1 slot.
        let desired = entries.div_ceil(500).max(1);
        let lease = STATUS_BUDGET.acquire(desired, cancel)?;
        #[cfg(target_os = "macos")]
        let apply_limit = (lease.stat_workers == 1 || entries > available.min(11)) && local_volume(r.root());
        #[cfg(not(target_os = "macos"))]
        let apply_limit = lease.stat_workers == 1 || entries > available.min(11);
        platform = platform
            .index(gix::worktree::IndexPersistedOrInMemory::Persisted(index))
            .index_worktree_options_mut(|opts| {
                if apply_limit {
                    opts.thread_limit = Some(lease.stat_workers);
                }
            });
        Some(lease)
    } else {
        None
    };

    // Literal pathspecs, as the Git command line runs these with `--literal-pathspecs`: a `*`
    // or `[` in a file name names that file, not a pattern. A path naming a folder still
    // covers what is below it (gitoxide matches the prefix at a `/`).
    let pathspec: Vec<gix::bstr::BString> =
        patterns.iter().map(|pattern| format!(":(literal){pattern}").into()).collect();
    let mut iter = platform
        .into_iter(pathspec)
        .map_err(|e| if cancel.is_some_and(CancellationToken::is_cancelled) { IdeError::cancelled() } else { gx(e) })?;
    for item in iter.by_ref() {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(IdeError::cancelled());
        }
        let item = item.map_err(|e| {
            if cancel.is_some_and(CancellationToken::is_cancelled) { IdeError::cancelled() } else { gx(e) }
        })?;
        match item {
            gix::status::Item::IndexWorktree(wt) => match wt {
                WtItem::Modification { rela_path, status, .. } => {
                    let path = to_string(rela_path.as_ref());
                    let kind = match status {
                        EntryStatus::Conflict { .. } => {
                            conflicts.insert(path.clone());
                            ChangeKind::Conflicted
                        }
                        EntryStatus::Change(WtChange::Removed) => ChangeKind::Deleted,
                        EntryStatus::Change(WtChange::SubmoduleModification(sub))
                            if untracked_only(&repo, &rela_path, &sub)? =>
                        {
                            continue;
                        }
                        // `content_change` is `None` when only the executable bit changed:
                        // still a modification `git status` lists and `git commit` records.
                        EntryStatus::Change(_) => ChangeKind::Modified,
                        EntryStatus::IntentToAdd => ChangeKind::Added,
                        EntryStatus::NeedsUpdate(_) => continue,
                    };
                    map.entry(path).or_default().unstaged = Some(kind);
                }
                WtItem::DirectoryContents { entry, .. } => {
                    if entry.status != gix::dir::entry::Status::Untracked {
                        continue;
                    }
                    let mut path = to_string(entry.rela_path.as_ref());
                    if ignored.is_ignored_path(&path) {
                        continue;
                    }
                    #[cfg(windows)]
                    if entry.disk_kind == Some(gix::dir::entry::Kind::Symlink) && is_junction(&r.abs_path(&path)) {
                        if !ignored_as_directory(&repo, entry.rela_path.as_ref())? {
                            junctions.push(path);
                        }
                        continue;
                    }
                    if entry.disk_kind.is_some_and(|k| k.is_dir()) && !path.ends_with('/') {
                        path.push('/');
                    }
                    map.entry(path).or_default().unstaged = Some(ChangeKind::Untracked);
                    untracked += 1;
                    if untracked > UNTRACKED_LIMIT {
                        // Gitoxide walks an untracked folder to the end to name it, git only to its first file.
                        drop(iter);
                        return cli_entries(r, ignored, patterns, "normal", cancel);
                    }
                }
                WtItem::Rewrite { dirwalk_entry, .. } => {
                    // Rewrites are disabled for index↔worktree, but stay correct if git config enables them.
                    let path = to_string(dirwalk_entry.rela_path.as_ref());
                    map.entry(path).or_default().unstaged = Some(ChangeKind::Untracked);
                }
            },
            gix::status::Item::TreeIndex(change) => {
                use gix::diff::index::ChangeRef;
                let version = |mode: gix::index::entry::Mode, id: &gix::oid| Some(format!("{:06o}:{id}", mode.bits()));
                match change {
                    ChangeRef::Addition { location, entry_mode, id, .. } => {
                        let e = map.entry(to_string(location.as_ref())).or_default();
                        e.staged = Some(ChangeKind::Added);
                        e.staged_version = version(entry_mode, &id);
                    }
                    ChangeRef::Deletion { location, .. } => {
                        map.entry(to_string(location.as_ref())).or_default().staged = Some(ChangeKind::Deleted);
                    }
                    ChangeRef::Modification { location, entry_mode, id, .. } => {
                        let e = map.entry(to_string(location.as_ref())).or_default();
                        e.staged = Some(ChangeKind::Modified);
                        e.staged_version = version(entry_mode, &id);
                    }
                    ChangeRef::Rewrite { source_location, location, entry_mode, id, copy, .. } => {
                        let e = map.entry(to_string(location.as_ref())).or_default();
                        e.staged_version = version(entry_mode, &id);
                        if copy {
                            e.staged = Some(ChangeKind::Added);
                        } else {
                            e.staged = Some(ChangeKind::Renamed);
                            e.renamed_from = Some(to_string(source_location.as_ref()));
                        }
                    }
                }
            }
        }
    }
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(IdeError::cancelled());
    }
    // A scoped scan cannot detect same-size edits outside its pathspec whose mtimes match the
    // index's clock tick. Rewriting the index now would make those entries look clean.
    // Gitoxide's index writer omits resolve-undo data. Keep those saved conflicts.
    // Serialize write-back and identity capture with watcher queries.
    if let Some(opened) = writeback_stamp
        && let Some(mut outcome) = iter.into_outcome()
        && outcome.has_changes()
        && outcome.worktree_index.resolve_undo().is_none()
    {
        let mut writes = crate::index_writes::lock();
        // Another process rewrote the index while this status run was reading it
        // (a branch switch rewriting thousands of worktree files is the usual case).
        // Writing the stale snapshot back would restore the previous branch's tree,
        // so drop the refresh and let the next status re-read the current index.
        #[cfg(test)]
        run_between_read_and_write();
        if opened.still_holds(&index_path) {
            match outcome.write_changes() {
                Some(Ok(_)) => writes.record(&index_path),
                Some(Err(e)) => tracing::debug!("could not write refreshed index: {e}"),
                None => {}
            }
        } else {
            tracing::debug!("index changed during status; skipping the stat refresh write-back");
        }
    }

    // Git enters a junction as any folder and gitoxide does not: ask git about these paths alone.
    #[cfg(windows)]
    if !junctions.is_empty() {
        let below = |path: &str| {
            junctions.iter().any(|j| path.strip_prefix(j.as_str()).is_some_and(|p| p.is_empty() || p.starts_with('/')))
        };
        map.retain(|path, _| !below(path));
        conflicts.retain(|path| !below(path));
        let (inside, conflicted) = cli_status_paths(r, ignored, &junctions, cancel)?;
        map.extend(inside);
        conflicts.extend(conflicted);
    }

    Ok((map, conflicts))
}

/// Those of `patterns` that lie in a junction.
#[cfg(windows)]
fn behind_junctions(r: &Repo, patterns: &[String]) -> Vec<String> {
    // Files of one refresh mostly share their folders.
    let mut known: HashMap<&str, bool> = HashMap::new();
    let mut inside = Vec::new();
    for path in patterns {
        let mut folders = path.match_indices('/').map(|(end, _)| &path[..end]);
        if folders.any(|dir| *known.entry(dir).or_insert_with(|| is_junction(&r.abs_path(dir)))) {
            inside.push(path.clone());
        }
    }
    inside
}

/// Git takes a junction for a directory, so a `build/` rule ignores it, and a symlink for a file.
/// Gitoxide (like `std`) reports both as symlinks: only the reparse tag tells them apart.
#[cfg(windows)]
fn is_junction(path: &Path) -> bool {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_TAG_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FileAttributeTagInfo,
        GetFileInformationByHandleEx,
    };
    const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;
    let Ok(file) = std::fs::OpenOptions::new()
        .access_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
    else {
        return false;
    };
    let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
    // SAFETY: the handle stays open for the call, and `info` is as large as the size passed.
    let read = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileAttributeTagInfo,
            (&raw mut info).cast(),
            size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
        )
    };
    read != 0 && info.ReparseTag == IO_REPARSE_TAG_MOUNT_POINT
}

/// Whether the ignore rules match `path` as a directory. Its parents are not ignored: the walk
/// got to it.
#[cfg(windows)]
fn ignored_as_directory(repo: &gix::Repository, path: &gix::bstr::BStr) -> IdeResult<bool> {
    let index = repo.index_or_empty().map_err(gx)?;
    let source = gix::worktree::stack::state::ignore::Source::WorktreeThenIdMappingIfNotSkipped;
    let mut excludes = repo.excludes(&index, None, source).map_err(gx)?;
    Ok(excludes.at_entry(path, Some(gix::index::entry::Mode::DIR)).map_err(gx)?.is_excluded())
}

/// A submodule's untracked files belong to its own changes, not the parent's gitlink (#9092).
/// `check_dirty` stops at the first hit. If that's untracked, check for tracked edits too,
/// without walking untracked files again or collecting a full diff for every submodule.
fn untracked_only(repo: &gix::Repository, path: &gix::bstr::BString, sub: &gix::submodule::Status) -> IdeResult<bool> {
    if sub.checked_out_head_id != sub.index_id
        || !matches!(sub.changes.as_deref(),
            Some([gix::status::Item::IndexWorktree(WtItem::DirectoryContents { entry, .. })])
                if entry.status == gix::dir::entry::Status::Untracked)
    {
        return Ok(false);
    }
    let Some(mut modules) = repo.submodules().map_err(gx)? else { return Ok(false) };
    let Some(module) = modules.find(|m| m.path().is_ok_and(|p| p == *path)) else { return Ok(false) };
    let tracked = module.status(gix::submodule::config::Ignore::Untracked, true).map_err(gx)?;
    Ok(tracked.is_dirty() == Some(false))
}

/// Keeps `git status` from rewriting the index with refreshed stat data. Such a write is not
/// one of ours to the watcher, so it would schedule another refresh, which runs git again (#4792).
fn read_only() -> [(&'static str, &'static std::ffi::OsStr); 1] {
    [("GIT_OPTIONAL_LOCKS", std::ffi::OsStr::new("0"))]
}

/// `-c` options for [`NETWORK_STAT_CONFIG`] when the work tree is on a network share.
fn network_args(r: &Repo) -> Vec<String> {
    if !on_network(r) {
        return Vec::new();
    }
    NETWORK_STAT_CONFIG.iter().flat_map(|(key, value)| ["-c".to_owned(), format!("{key}={value}")]).collect()
}

/// Runs `git status`; when rename detection needs a blob that cannot be fetched (Restricted Mode
/// sets `GIT_NO_LAZY_FETCH`, or the promisor remote is unreachable), retries once without it.
/// The message is stable because `cli::command` pins `LC_ALL=C`.
fn run_status(r: &Repo, mut args: Vec<&str>, cancel: Option<&CancellationToken>) -> IdeResult<crate::cli::Output> {
    let fallback = CancellationToken::new();
    let token = cancel.unwrap_or(&fallback);
    let out = crate::cli::run_raw_env_cancellable(r.root(), &args, None, &read_only(), token)?;
    if out.code == Some(0) {
        return Ok(out);
    }
    if String::from_utf8_lossy(&out.stderr).contains("promisor remote") {
        let at = args.iter().position(|a| *a == "status").map_or(args.len(), |i| i + 1);
        args.insert(at, "--no-renames");
        return crate::cli::run_env_cancellable(r.root(), &args, None, &read_only(), token);
    }
    Err(crate::cli::failure(&args, &out.stderr, &out.stdout, out.code))
}

#[cfg(test)]
fn cli_status(r: &Repo, ignored: &IgnoredNames) -> IdeResult<Entries> {
    cli_status_cancellable(r, ignored, None)
}

/// `git status --porcelain=v2`: what git lists, unreadable directories skipped.
/// In Restricted Mode git compares content without the repository's clean/process
/// filters and doesn't ask submodules for their own status (which runs their config).
fn cli_status_cancellable(r: &Repo, ignored: &IgnoredNames, cancel: Option<&CancellationToken>) -> IdeResult<Entries> {
    cli_status_paths(r, ignored, &[], cancel)
}

/// `git status` for `paths` only (empty: everything), parsed and filtered like the full one.
fn cli_status_paths(
    r: &Repo,
    ignored: &IgnoredNames,
    paths: &[String],
    cancel: Option<&CancellationToken>,
) -> IdeResult<Entries> {
    let entries = cli_entries(r, ignored, paths, "all", cancel)?;
    if too_many_untracked(&entries) { cli_entries(r, ignored, paths, "normal", cancel) } else { Ok(entries) }
}

/// `--literal-pathspecs` keeps a `*` or `[` in a file name from being read as a pattern.
/// `untracked`: git's `--untracked-files` mode.
fn cli_entries(
    r: &Repo,
    ignored: &IgnoredNames,
    paths: &[String],
    untracked: &str,
    cancel: Option<&CancellationToken>,
) -> IdeResult<Entries> {
    let fallback = CancellationToken::new();
    let token = cancel.unwrap_or(&fallback);
    let overrides = crate::cli::filter_overrides(r.root(), token)?;
    let mut args: Vec<&str> = overrides.iter().map(String::as_str).collect();
    let network = network_args(r);
    args.extend(network.iter().map(String::as_str));
    let mode = format!("--untracked-files={untracked}");
    args.extend(["--literal-pathspecs", "status", "--porcelain=v2", "-z", &mode]);
    if !crate::execution_allowed() {
        args.push("--ignore-submodules=dirty");
    }
    if !paths.is_empty() {
        args.push("--");
        args.extend(paths.iter().map(String::as_str));
    }
    let out = run_status(r, args, cancel)?;
    Ok(parse_porcelain_v2(&String::from_utf8_lossy(&out.stdout), ignored))
}

fn parse_porcelain_v2(out: &str, ignored: &IgnoredNames) -> Entries {
    let kind = |c: u8| match c {
        b'M' | b'T' => Some(ChangeKind::Modified),
        b'A' | b'C' => Some(ChangeKind::Added),
        b'D' => Some(ChangeKind::Deleted),
        b'R' => Some(ChangeKind::Renamed),
        _ => None,
    };
    let mut map: BTreeMap<String, Entry> = BTreeMap::new();
    let mut conflicts: HashSet<String> = HashSet::new();
    let mut records = out.split('\0');
    while let Some(record) = records.next() {
        let (tag, rest) = record.split_once(' ').unwrap_or((record, ""));
        match tag {
            // `1 XY sub mH mI mW hH hI path`, `2 … Xscore path` + NUL + the original path.
            "1" | "2" => {
                let fields = if tag == "1" { 8 } else { 9 };
                let mut parts = rest.splitn(fields, ' ');
                let xy = parts.next().unwrap_or("..").as_bytes();
                let sub = parts.next();
                let mut parts = parts.skip(1);
                let mode = parts.next();
                let id = parts.nth(2);
                let Some(path) = parts.nth(fields - 8) else { continue };
                // S..U has only untracked content. The parent may still have a staged gitlink.
                let worktree = xy.get(1).copied().filter(|&c| c != b'M' || sub != Some("S..U")).and_then(kind);
                let e = map.entry(path.to_owned()).or_default();
                e.staged = xy.first().copied().and_then(kind);
                e.staged_version = match (e.staged, mode, id) {
                    (None | Some(ChangeKind::Deleted), ..) => None,
                    (_, Some(mode), Some(id)) => Some(format!("{mode}:{id}")),
                    _ => None,
                };
                // Intent to add shows as `.A`. Git pairs an intent-to-add file with a deleted one
                // as a worktree rename (`.R`), which gitoxide (worktree renames off) reports as
                // an addition and a deletion. The deleted source may get its own record too.
                e.unstaged = match worktree {
                    Some(ChangeKind::Renamed) => Some(ChangeKind::Added),
                    other => other.or(e.unstaged),
                };
                if tag == "2" {
                    let from = records.next().unwrap_or_default();
                    if e.staged == Some(ChangeKind::Renamed) {
                        e.renamed_from = Some(from.to_owned());
                    }
                    if worktree == Some(ChangeKind::Renamed) {
                        map.entry(from.to_owned()).or_default().unstaged = Some(ChangeKind::Deleted);
                    }
                }
            }
            // `u XY sub m1 m2 m3 mW h1 h2 h3 path`
            "u" => {
                if let Some(path) = rest.splitn(10, ' ').nth(9) {
                    conflicts.insert(path.to_owned());
                    map.entry(path.to_owned()).or_default().unstaged = Some(ChangeKind::Conflicted);
                }
            }
            "?" if !rest.is_empty() && !ignored.is_ignored_path(rest) => {
                map.entry(rest.to_owned()).or_default().unstaged = Some(ChangeKind::Untracked);
            }
            _ => {}
        }
    }
    (map, conflicts)
}

/// Lets a test land an external index write in the window between the status run
/// reading the index and its write-back — the interleaving issue #471 describes.
#[cfg(test)]
fn run_between_read_and_write() {
    let mut hook = BETWEEN_READ_AND_WRITE.with(|h| h.borrow_mut().take());
    if let Some(hook) = hook.take() {
        hook();
    }
}

#[cfg(test)]
thread_local! {
    static BETWEEN_READ_AND_WRITE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        std::cell::RefCell::new(None);
    static LINE_ENDING_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn line_ending_reads() -> usize {
    LINE_ENDING_READS.with(std::cell::Cell::get)
}

#[cfg(test)]
fn reset_line_ending_reads() {
    LINE_ENDING_READS.with(|n| n.set(0));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .current_dir(dir)
            .args(["-c", "init.defaultBranch=main", "-c", "core.autocrlf=false"])
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .expect("git runs");
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    fn commit_all(dir: &Path, msg: &str) {
        git(dir, &["add", "-A"]);
        git(dir, &["commit", "-q", "-m", msg]);
    }

    /// #471: a status run that read the index before an external `git switch`
    /// finished must not write its stale snapshot back over the new index.
    #[test]
    fn an_external_index_write_during_status_is_not_overwritten() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        git(dir, &["config", "user.name", "Test User"]);
        git(dir, &["config", "user.email", "test@example.com"]);
        git(dir, &["config", "commit.gpgsign", "false"]);
        std::fs::write(dir.join("base.txt"), "base\n").unwrap();
        commit_all(dir, "base");
        // A branch that differs by a file and a deletion, so a switch rewrites the index.
        git(dir, &["checkout", "-q", "-b", "other"]);
        std::fs::write(dir.join("other.txt"), "other\n").unwrap();
        std::fs::remove_file(dir.join("base.txt")).unwrap();
        commit_all(dir, "other");
        git(dir, &["checkout", "-q", "main"]);
        // Rewrite a file with identical content: its stat info no longer matches the
        // index, so the status run refreshes it and has an index write-back to make.
        std::fs::write(dir.join("base.txt"), "base\n").unwrap();

        let repo = Repo::discover(dir).unwrap().expect("repository found");
        let switched = dir.to_path_buf();
        let hook_ran = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ran = hook_ran.clone();
        BETWEEN_READ_AND_WRITE.with(|h| {
            *h.borrow_mut() = Some(Box::new(move || {
                ran.store(true, std::sync::atomic::Ordering::SeqCst);
                git(&switched, &["switch", "-q", "--force", "other"]);
            }));
        });
        // The status result itself describes the tree as it was when it read the index
        // (base.txt still modified there); what matters is that it does not write that
        // snapshot back over the index `git switch` produced.
        repo.status().expect("status runs");
        assert!(hook_ran.load(std::sync::atomic::Ordering::SeqCst), "the external write landed mid-status");

        // The index on disk is the one `git switch` wrote: its entries match the new branch.
        let listed = Command::new("git").current_dir(dir).args(["ls-files"]).output().unwrap();
        let files = String::from_utf8_lossy(&listed.stdout);
        assert!(files.contains("other.txt"), "{files}");
        assert!(!files.contains("base.txt"), "{files}");
        // Nothing staged: HEAD and index agree.
        let staged = Command::new("git").current_dir(dir).args(["diff", "--cached", "--stat"]).output().unwrap();
        assert!(staged.stdout.is_empty(), "{}", String::from_utf8_lossy(&staged.stdout));
    }

    /// #4792: the dirty-scope `git status` must not rewrite the index after refreshing stale
    /// stat data, or the watcher sees a foreign index write and refreshes again.
    #[test]
    fn restricted_git_status_leaves_the_index_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        git(dir, &["config", "user.name", "Test User"]);
        git(dir, &["config", "user.email", "test@example.com"]);
        git(dir, &["config", "commit.gpgsign", "false"]);
        std::fs::write(dir.join("a.txt"), "a\n").unwrap();
        commit_all(dir, "base");
        // Same content, new stat data: plain `git status` would refresh and write the index.
        std::thread::sleep(std::time::Duration::from_millis(1100));
        std::fs::write(dir.join("a.txt"), "a\n").unwrap();
        let index = dir.join(".git/index");
        let before = std::fs::read(&index).unwrap();

        let repo = Repo::discover(dir).unwrap().expect("repository found");
        let _scope = crate::ExecutionScope::enter(false);
        assert!(cli_status(&repo, &IgnoredNames::default()).unwrap().0.is_empty());
        assert_eq!(std::fs::read(&index).unwrap(), before, "full git status rewrote the index");
        assert!(status_paths(&repo, &["a.txt".to_owned()]).unwrap().is_empty());
        assert_eq!(std::fs::read(&index).unwrap(), before, "path-limited git status rewrote the index");
    }

    /// git's porcelain answer (used when gitoxide can't read the tree) matches gitoxide's.
    #[test]
    fn git_and_gitoxide_report_the_same_status() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        git(dir, &["config", "user.name", "Test User"]);
        git(dir, &["config", "user.email", "test@example.com"]);
        git(dir, &["config", "commit.gpgsign", "false"]);
        for f in ["modified.txt", "staged.txt", "deleted.txt", "staged_del.txt", "both.txt", "conflict.txt"] {
            std::fs::write(dir.join(f), "a\n").unwrap();
        }
        std::fs::write(dir.join("rename_me.txt"), "some longer content\nthat is stable\nfor rename detection\n")
            .unwrap();
        commit_all(dir, "base");
        git(dir, &["checkout", "-q", "-b", "side"]);
        std::fs::write(dir.join("conflict.txt"), "side\n").unwrap();
        commit_all(dir, "side");
        git(dir, &["checkout", "-q", "main"]);
        std::fs::write(dir.join("conflict.txt"), "main\n").unwrap();
        commit_all(dir, "main");
        let merge = Command::new("git").current_dir(dir).args(["merge", "-q", "side"]).output().unwrap();
        assert!(!merge.status.success());

        std::fs::write(dir.join("modified.txt"), "b\n").unwrap();
        std::fs::write(dir.join("staged.txt"), "b\n").unwrap();
        git(dir, &["add", "staged.txt"]);
        std::fs::remove_file(dir.join("deleted.txt")).unwrap();
        git(dir, &["rm", "-q", "staged_del.txt"]);
        std::fs::write(dir.join("both.txt"), "b\n").unwrap();
        git(dir, &["add", "both.txt"]);
        std::fs::write(dir.join("both.txt"), "c\n").unwrap();
        git(dir, &["mv", "rename_me.txt", "renamed with space.txt"]);
        std::fs::create_dir_all(dir.join("new dir")).unwrap();
        std::fs::write(dir.join("new dir/untracked.txt"), "u\n").unwrap();
        std::fs::write(dir.join("intent.txt"), "i\n").unwrap();
        git(dir, &["add", "-N", "intent.txt"]);

        let repo = Repo::discover(dir).unwrap().expect("repository found");
        let ignored = IgnoredNames::default();
        let show = |(map, conflicts): Entries| {
            let mut c: Vec<_> = conflicts.into_iter().collect();
            c.sort();
            let m: Vec<_> = map
                .into_iter()
                .map(|(k, e)| format!("{k}: {:?} {:?} {:?}", e.staged, e.unstaged, e.renamed_from))
                .collect();
            (m, c)
        };
        let from_git = show(cli_status(&repo, &ignored).unwrap());
        assert_eq!(from_git, show(gix_status(&repo, &ignored).unwrap()));
        assert!(from_git.0.iter().any(|l| l.starts_with("renamed with space.txt: Some(Renamed)")), "{from_git:?}");
        assert_eq!(from_git.1, ["conflict.txt"]);
    }

    /// The record shapes git printed for the test below, so the parser stays covered even where a
    /// git version would not pair the files.
    #[test]
    fn porcelain_v2_worktree_rename_lists_the_source_as_deleted() {
        let hash = "80c05672937255a517f4b7439a40d9038fc49d4b";
        let rename = format!("2 .R N... 100644 100644 100644 {hash} {hash} R100 a.txt\0b.txt\0");
        let staged = format!("1 M. N... 100644 100644 100644 {hash} {hash} b.txt\0");
        for out in [rename.clone(), rename.clone() + &staged, staged + &rename] {
            let (map, _) = parse_porcelain_v2(&out, &IgnoredNames::default());
            assert_eq!(map["a.txt"].unstaged, Some(ChangeKind::Added), "{out:?}");
            assert_eq!(map["b.txt"].unstaged, Some(ChangeKind::Deleted), "{out:?}");
        }
    }

    /// An intent-to-add file that git pairs with a deleted tracked file comes out as a worktree
    /// rename (`.R`); gitoxide, with worktree renames off, reports a new file and a deletion.
    #[test]
    fn git_and_gitoxide_agree_on_an_intent_to_add_rename() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        git(dir, &["config", "user.name", "Test User"]);
        git(dir, &["config", "user.email", "test@example.com"]);
        git(dir, &["config", "commit.gpgsign", "false"]);
        let text = "some longer content\nthat is stable\nfor rename detection\n";
        std::fs::write(dir.join("b.txt"), text).unwrap();
        std::fs::write(dir.join("c.txt"), text.repeat(2)).unwrap();
        std::fs::write(dir.join("g.txt"), text.repeat(4)).unwrap();
        std::fs::write(dir.join("j.txt"), text.repeat(6)).unwrap();
        commit_all(dir, "base");
        // git lists this as `2 .R … R100 a.txt\0b.txt`.
        std::fs::rename(dir.join("b.txt"), dir.join("a.txt")).unwrap();
        git(dir, &["add", "-N", "a.txt"]);
        // A source with a staged change has its own `1 M.` record, here before the rename's.
        std::fs::write(dir.join("c.txt"), text.repeat(3)).unwrap();
        git(dir, &["add", "c.txt"]);
        std::fs::rename(dir.join("c.txt"), dir.join("e.txt")).unwrap();
        git(dir, &["add", "-N", "e.txt"]);
        // … and here after it.
        std::fs::write(dir.join("g.txt"), text.repeat(5)).unwrap();
        git(dir, &["add", "g.txt"]);
        std::fs::rename(dir.join("g.txt"), dir.join("f.txt")).unwrap();
        git(dir, &["add", "-N", "f.txt"]);
        // A staged rename renamed again in the worktree: `2 R. k.txt←j.txt` and `2 .R l.txt←k.txt`.
        git(dir, &["mv", "j.txt", "k.txt"]);
        std::fs::rename(dir.join("k.txt"), dir.join("l.txt")).unwrap();
        git(dir, &["add", "-N", "l.txt"]);

        let repo = Repo::discover(dir).unwrap().expect("repository found");
        let ignored = IgnoredNames::default();
        let show = |(map, _): Entries| -> Vec<String> {
            map.into_iter().map(|(k, e)| format!("{k}: {:?} {:?} {:?}", e.staged, e.unstaged, e.renamed_from)).collect()
        };
        let from_git = show(cli_status(&repo, &ignored).unwrap());
        assert_eq!(
            from_git,
            [
                "a.txt: None Some(Added) None",
                "b.txt: None Some(Deleted) None",
                "c.txt: Some(Modified) Some(Deleted) None",
                "e.txt: None Some(Added) None",
                "f.txt: None Some(Added) None",
                "g.txt: Some(Modified) Some(Deleted) None",
                "k.txt: Some(Renamed) Some(Deleted) Some(\"j.txt\")",
                "l.txt: None Some(Added) None",
            ]
        );
        assert_eq!(from_git, show(gix_status(&repo, &ignored).unwrap()));
    }

    /// A chmod-only change is a modification `git status` lists and `git commit`
    /// records, so status keeps it (#2853): hidden, the Commit view could not show
    /// or commit what a push would carry. `core.fileMode=false` reports nothing.
    #[cfg(unix)]
    #[test]
    fn a_mode_only_change_is_reported_only_when_git_tracks_modes() {
        use std::os::unix::fs::PermissionsExt;
        for file_mode in ["true", "false"] {
            let tmp = tempfile::tempdir().unwrap();
            let dir = tmp.path();
            git(dir, &["init", "-q"]);
            git(dir, &["config", "user.name", "Test User"]);
            git(dir, &["config", "user.email", "test@example.com"]);
            git(dir, &["config", "commit.gpgsign", "false"]);
            git(dir, &["config", "core.fileMode", file_mode]);
            std::fs::write(dir.join("script.sh"), "#!/bin/sh\n").unwrap();
            commit_all(dir, "base");
            std::fs::set_permissions(dir.join("script.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();

            let repo = Repo::discover(dir).unwrap().expect("repository found");
            let status = repo.status().unwrap();
            let entry = status.iter().find(|f| f.rel_path == "script.sh");
            if file_mode == "true" {
                assert_eq!(
                    entry.and_then(|f| f.unstaged),
                    Some(ChangeKind::Modified),
                    "a mode-only change is modified"
                );
            } else {
                assert!(entry.is_none(), "core.fileMode=false hides mode changes");
            }
        }
    }

    /// git answers status when gitoxide can't read a directory; in Restricted Mode that run
    /// must not execute the repository's filters.
    #[cfg(unix)]
    #[test]
    fn restricted_status_fallback_does_not_run_repository_filters() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        git(dir, &["init", "-q"]);
        git(dir, &["config", "user.name", "Test User"]);
        git(dir, &["config", "user.email", "test@example.com"]);
        git(dir, &["config", "commit.gpgsign", "false"]);
        std::fs::write(dir.join("a.txt"), "same\n").unwrap();
        commit_all(dir, "base");
        let marker = dir.join(".git/executed");
        let script = dir.join(".git/marker.sh");
        std::fs::write(&script, format!("#!/bin/sh\ntouch '{}'\ncat\n", marker.display())).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        git(dir, &["config", "filter.marker.clean", script.to_str().unwrap()]);
        std::fs::write(dir.join(".gitattributes"), "*.txt filter=marker\n").unwrap();
        // Same size, new mtime: git has to read (and clean) the file to tell whether it changed.
        std::thread::sleep(std::time::Duration::from_millis(1100));
        std::fs::write(dir.join("a.txt"), "diff\n").unwrap();

        let repo = Repo::discover(dir).unwrap().expect("repository found");
        let entries = {
            let _scope = crate::ExecutionScope::enter(false);
            cli_status(&repo, &IgnoredNames::default()).unwrap()
        };
        assert!(entries.0.contains_key("a.txt"), "the change is still listed");
        assert!(!marker.exists(), "Restricted Mode ran the repository's clean filter");
        // Control: a trusted run does use the filter, so the fixture is live.
        let _scope = crate::ExecutionScope::enter(true);
        cli_status(&repo, &IgnoredNames::default()).unwrap();
        assert!(marker.exists(), "control: git status did not run the filter");
    }

    fn committed_repo(dir: &Path) {
        git(dir, &["init", "-q"]);
        git(dir, &["config", "user.name", "Test User"]);
        git(dir, &["config", "user.email", "test@example.com"]);
        git(dir, &["config", "commit.gpgsign", "false"]);
        std::fs::write(dir.join("a.txt"), "same\n").unwrap();
        std::fs::write(dir.join("b.txt"), "same\n").unwrap();
        commit_all(dir, "base");
    }

    /// The dirty-scope refresh in Restricted Mode reads the named paths only: it used to answer
    /// with the full status, which walks the whole tree for one saved file.
    #[test]
    fn restricted_status_paths_reads_only_the_named_paths() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        committed_repo(dir);
        std::fs::write(dir.join("a.txt"), "changed\n").unwrap();
        std::fs::write(dir.join("b.txt"), "changed\n").unwrap();

        let repo = Repo::discover(dir).unwrap().expect("repository found");
        let one = repo.status_paths(&[repo.root().join("a.txt")]).unwrap();
        assert_eq!(one.iter().map(|s| s.rel_path.as_str()).collect::<Vec<_>>(), ["a.txt"]);
        assert_eq!(repo.status().unwrap().len(), 2, "the full status still lists both");
    }

    /// The scoped read is `git status`, which applies the repository's clean filters to compare
    /// content: Restricted Mode must empty them there as it does for the full read.
    #[cfg(unix)]
    #[test]
    fn restricted_status_paths_does_not_run_repository_filters() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        committed_repo(dir);
        let marker = dir.join(".git/executed");
        let script = dir.join(".git/marker.sh");
        std::fs::write(&script, format!("#!/bin/sh\ntouch '{}'\ncat\n", marker.display())).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        git(dir, &["config", "filter.marker.clean", script.to_str().unwrap()]);
        std::fs::write(dir.join(".gitattributes"), "*.txt filter=marker\n").unwrap();
        // Same size, new mtime: git has to read (and clean) the file to tell whether it changed.
        std::thread::sleep(std::time::Duration::from_millis(1100));
        std::fs::write(dir.join("a.txt"), "diff\n").unwrap();

        let repo = Repo::discover(dir).unwrap().expect("repository found");
        let paths = [repo.root().join("a.txt")];
        let listed = repo.status_paths(&paths).unwrap();
        assert_eq!(listed.len(), 1, "the change is still listed");
        assert!(!marker.exists(), "Restricted Mode ran the repository's clean filter");
        // Control: a trusted run does use the filter, so the fixture is live.
        repo.set_execution_allowed(true);
        repo.status_paths(&paths).unwrap();
        assert!(marker.exists(), "control: git status did not run the filter");
    }

    #[test]
    fn crlf_compaction_matches_the_original_byte_filter() {
        for len in 0..=6 {
            for mut value in 0..4usize.pow(len) {
                let mut bytes: Vec<_> = (0..len)
                    .map(|_| {
                        let b = [b'\r', b'\n', 0, 0xff][value % 4];
                        value /= 4;
                        b
                    })
                    .collect();
                let mut expected = Vec::new();
                let mut iter = bytes.iter().peekable();
                while let Some(&byte) = iter.next() {
                    if byte != b'\r' || iter.peek() != Some(&&b'\n') {
                        expected.push(byte);
                    }
                }
                assert_eq!(crlf_to_lf(&mut bytes), expected);
            }
        }
    }

    /// #9342: a worktree file whose text differs from the index only in line endings is listed by
    /// `git status` (its size changed) while `git add` commits nothing, so the Commit view must not
    /// offer it. A real edit next to it stays listed.
    #[test]
    fn a_line_ending_only_change_is_not_listed() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        git(dir, &["config", "user.name", "Test User"]);
        git(dir, &["config", "user.email", "test@example.com"]);
        git(dir, &["config", "commit.gpgsign", "false"]);
        git(dir, &["config", "core.autocrlf", "false"]);
        std::fs::write(dir.join(".gitattributes"), "*.js text eol=lf\n").unwrap();
        std::fs::write(dir.join("crlf.js"), "const a = 1;\nexport default a;\n").unwrap();
        std::fs::write(dir.join("raw.txt"), "one\ntwo\n").unwrap();
        std::fs::write(dir.join("edited.js"), "const b = 1;\nexport default b;\n").unwrap();
        commit_all(dir, "base");
        std::thread::sleep(std::time::Duration::from_millis(1100));
        // Same text, CRLF on disk, next to a real edit under the same attribute.
        std::fs::write(dir.join("crlf.js"), "const a = 1;\r\nexport default a;\r\n").unwrap();
        std::fs::write(dir.join("edited.js"), "const b = 2;\r\nexport default b;\r\n").unwrap();
        // No `text` attribute: `git add` would store the CRLF, so this is a real change.
        std::fs::write(dir.join("raw.txt"), "one\r\ntwo\r\n").unwrap();

        let repo = Repo::discover(dir).unwrap().expect("repository found");
        repo.set_execution_allowed(true);
        let listed: Vec<String> = repo.status().unwrap().into_iter().map(|f| f.rel_path).collect();
        assert_eq!(listed, ["edited.js", "raw.txt"], "the real edits are listed");
        let scoped: Vec<String> =
            repo.status_paths(&[repo.root().join("crlf.js")]).unwrap().into_iter().map(|f| f.rel_path).collect();
        assert!(scoped.is_empty(), "the scoped read agrees");
        // Control: the line-ending-only file really would commit nothing.
        git(dir, &["add", "crlf.js"]);
        let after = Command::new("git")
            .current_dir(dir)
            .args(["-c", "core.autocrlf=false", "status", "--porcelain", "--", "crlf.js"])
            .output()
            .unwrap();
        assert!(after.stdout.is_empty(), "git add changed nothing: {}", String::from_utf8_lossy(&after.stdout));
    }

    fn trusted_repo(dir: &Path) -> Repo {
        let repo = Repo::discover(dir).unwrap().expect("repository found");
        repo.set_execution_allowed(true);
        repo
    }

    /// A refresh of an unchanged modified file must not read that file again for the CRLF check.
    #[test]
    fn a_second_status_does_not_reread_an_unchanged_file_for_the_crlf_check() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        git(dir, &["config", "user.name", "Test User"]);
        git(dir, &["config", "user.email", "test@example.com"]);
        git(dir, &["config", "commit.gpgsign", "false"]);
        std::fs::write(dir.join("a.txt"), "one\n").unwrap();
        commit_all(dir, "base");
        std::thread::sleep(std::time::Duration::from_millis(1100));
        std::fs::write(dir.join("a.txt"), "two\n").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100));

        let repo = trusted_repo(dir);
        reset_line_ending_reads();
        let first: Vec<String> = repo.status().unwrap().into_iter().map(|f| f.rel_path).collect();
        assert_eq!(first, ["a.txt"]);
        let after_first = line_ending_reads();
        assert!(after_first >= 1, "the first status reads the modified file for the CRLF check");

        let second: Vec<String> = repo.status().unwrap().into_iter().map(|f| f.rel_path).collect();
        assert_eq!(second, first);
        assert_eq!(line_ending_reads(), after_first, "an unchanged file is not read again for the CRLF check");
    }

    /// Cached CR flag and normalized hash must not keep the previous Changes answer after the
    /// worktree bytes or the index blob change.
    #[test]
    fn changing_content_or_the_index_invalidates_the_cached_crlf_answer() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        git(dir, &["config", "user.name", "Test User"]);
        git(dir, &["config", "user.email", "test@example.com"]);
        git(dir, &["config", "commit.gpgsign", "false"]);
        git(dir, &["config", "core.autocrlf", "false"]);
        std::fs::write(dir.join(".gitattributes"), "*.js text eol=lf\n").unwrap();
        std::fs::write(dir.join("crlf.js"), "const a = 1;\nexport default a;\n").unwrap();
        commit_all(dir, "base");
        std::thread::sleep(std::time::Duration::from_millis(1100));
        std::fs::write(dir.join("crlf.js"), "const a = 1;\r\nexport default a;\r\n").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100));

        let repo = trusted_repo(dir);
        assert!(repo.status().unwrap().is_empty(), "the line-ending-only file is hidden");
        assert!(repo.status().unwrap().is_empty(), "the same answer is reused while nothing changed");

        std::thread::sleep(std::time::Duration::from_millis(1100));
        std::fs::write(dir.join("crlf.js"), "const a = 2;\r\nexport default a;\r\n").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100));
        let listed: Vec<String> = repo.status().unwrap().into_iter().map(|f| f.rel_path).collect();
        assert_eq!(listed, ["crlf.js"], "a real edit is listed after the content change");

        // Restore a line-ending-only worktree, then point the index at another blob without
        // touching the worktree file. The cached hash must be checked against the new entry.
        std::fs::write(dir.join("crlf.js"), "const a = 1;\r\nexport default a;\r\n").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100));
        assert!(repo.status().unwrap().is_empty(), "the restored CRLF-only file is hidden again");
        std::fs::write(dir.join("other.js"), "const other = 1;\n").unwrap();
        let hashed = Command::new("git").current_dir(dir).args(["hash-object", "-w", "other.js"]).output().unwrap();
        assert!(hashed.status.success(), "{}", String::from_utf8_lossy(&hashed.stderr));
        let blob = String::from_utf8(hashed.stdout).unwrap();
        git(dir, &["update-index", "--cacheinfo", &format!("100644,{},crlf.js", blob.trim())]);
        std::fs::remove_file(dir.join("other.js")).unwrap();
        let listed: Vec<String> = repo.status().unwrap().into_iter().map(|f| f.rel_path).collect();
        assert_eq!(listed, ["crlf.js"], "the index blob change is a real difference");
    }

    #[test]
    fn status_budget_caps_concurrent_slots_and_cancels_waiters() {
        let budget = StatusBudget::with_total(6);
        let solo = budget.acquire(6, None).unwrap();
        assert_eq!(solo.slots, 6);
        assert_eq!(solo.stat_workers, 6);

        // While all 6 slots are held, a cancellable waiter aborts promptly without blocking.
        let cancel = CancellationToken::new();
        let cancel_clone = cancel.clone();
        std::thread::scope(|scope| {
            let waiter = scope.spawn(|| budget.acquire(2, Some(&cancel_clone)));
            std::thread::sleep(Duration::from_millis(25));
            cancel.cancel();
            let err = waiter.join().unwrap().err().expect("waiter must cancel");
            assert_eq!(err.kind, ErrorKind::Cancelled);
        });
        drop(solo);

        // Multiple concurrent acquisitions never exceed the total budget of 6 slots.
        let in_use = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    let lease = budget.acquire(4, None).unwrap();
                    let now = in_use.fetch_add(lease.slots, Ordering::SeqCst) + lease.slots;
                    peak.fetch_max(now, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(10));
                    in_use.fetch_sub(lease.slots, Ordering::SeqCst);
                });
            }
        });
        assert!(peak.load(Ordering::SeqCst) <= 6, "peak slots exceeded budget: {}", peak.load(Ordering::SeqCst));
        assert_eq!(budget.state.lock().unwrap().free, 6, "all slots returned on drop");
    }

    #[test]
    fn status_flights_coalesce_overlapping_callers_without_stale_reads() {
        let flights = StatusFlights::default();
        let key = StatusFlightKey {
            git_dir: PathBuf::from("/synthetic/repo/.git"),
            ignored: IgnoredNames::default(),
            cli_status: false,
            execution_allowed: true,
        };
        let runs = Arc::new(AtomicUsize::new(0));
        let version = Arc::new(AtomicUsize::new(1));
        let first_entered = Arc::new(std::sync::Barrier::new(2));
        let release_first = Arc::new(std::sync::Barrier::new(2));

        let row = |v: usize| FileStatus {
            path: PathBuf::from(format!("/synthetic/repo/v{v}.txt")).into(),
            rel_path: format!("v{v}.txt"),
            staged: None,
            unstaged: Some(ChangeKind::Modified),
            renamed_from: None,
            dir: false,
            staged_version: None,
        };

        std::thread::scope(|scope| {
            let first = scope.spawn({
                let (flights, key, runs, version, entered, release) = (
                    &flights,
                    key.clone(),
                    runs.clone(),
                    version.clone(),
                    first_entered.clone(),
                    release_first.clone(),
                );
                move || {
                    flights.run(key, None, |_| {
                        runs.fetch_add(1, Ordering::SeqCst);
                        let v = version.load(Ordering::SeqCst);
                        entered.wait();
                        release.wait();
                        Ok(vec![row(v)])
                    })
                }
            });

            // Wait until Flight 1 is actively running, then mutate state before Callers 2..5 arrive.
            first_entered.wait();
            version.store(2, Ordering::SeqCst);

            let queued: Vec<_> = (0..4)
                .map(|_| {
                    let (flights, key, runs, version) = (&flights, key.clone(), runs.clone(), version.clone());
                    scope.spawn(move || {
                        flights.run(key, None, |_| {
                            runs.fetch_add(1, Ordering::SeqCst);
                            let v = version.load(Ordering::SeqCst);
                            Ok(vec![row(v)])
                        })
                    })
                })
                .collect();

            // Give the 4 arrivals a moment to queue on the same follow-up batch, then release Flight 1.
            std::thread::sleep(Duration::from_millis(25));
            release_first.wait();

            assert_eq!(first.join().unwrap().unwrap()[0].rel_path, "v1.txt");
            for handle in queued {
                let res = handle.join().unwrap().unwrap();
                assert_eq!(res[0].rel_path, "v2.txt", "queued callers must observe post-edit state");
            }
        });
        assert_eq!(runs.load(Ordering::SeqCst), 2, "4 overlapping arrivals must coalesce into 1 follow-up run");
    }

    #[test]
    fn status_flights_cancel_queued_and_solo_active_waiters() {
        let flights = StatusFlights::default();
        let key = StatusFlightKey {
            git_dir: PathBuf::from("/synthetic/cancel/.git"),
            ignored: IgnoredNames::default(),
            cli_status: false,
            execution_allowed: true,
        };
        let entered = Arc::new(std::sync::Barrier::new(2));
        let leader_cancel = CancellationToken::new();

        std::thread::scope(|scope| {
            let leader = scope.spawn({
                let (flights, key, entered, token) = (&flights, key.clone(), entered.clone(), leader_cancel.clone());
                move || {
                    flights.run(key, Some(&token), |flight_cancel| {
                        let flight_cancel = flight_cancel.expect("cancellable leader receives flight token");
                        entered.wait();
                        while !flight_cancel.is_cancelled() {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(IdeError::cancelled())
                    })
                }
            });

            entered.wait();

            // A queued waiter cancels immediately while the leader is still busy.
            let waiter_cancel = CancellationToken::new();
            let queued = scope.spawn({
                let (flights, key, token) = (&flights, key.clone(), waiter_cancel.clone());
                move || flights.run(key, Some(&token), |_| Ok(Vec::new()))
            });
            std::thread::sleep(Duration::from_millis(20));
            waiter_cancel.cancel();
            let err = queued.join().unwrap().expect_err("queued waiter must cancel");
            assert_eq!(err.kind, ErrorKind::Cancelled);

            // Now cancelling the solo leader propagates into `flight_cancel` and stops it promptly.
            leader_cancel.cancel();
            let err = leader.join().unwrap().expect_err("leader must cancel");
            assert_eq!(err.kind, ErrorKind::Cancelled);
        });
    }

    #[test]
    fn status_cancellable_honours_token_and_matches_status() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        committed_repo(dir);
        std::fs::write(dir.join("a.txt"), "edited\n").unwrap();
        std::fs::write(dir.join("new.txt"), "untracked\n").unwrap();

        let repo = trusted_repo(dir);
        let cancelled = CancellationToken::new();
        cancelled.cancel();

        let err = repo.status_cancellable(&cancelled).unwrap_err();
        assert_eq!(err.kind, ErrorKind::Cancelled);
        let err = repo.status_paths_cancellable(&[dir.join("a.txt")], &cancelled).unwrap_err();
        assert_eq!(err.kind, ErrorKind::Cancelled);

        let live = CancellationToken::new();
        let key = |rows: Vec<FileStatus>| {
            rows.into_iter().map(|f| (f.rel_path, f.staged, f.unstaged, f.renamed_from, f.dir)).collect::<Vec<_>>()
        };
        assert_eq!(key(repo.status_cancellable(&live).unwrap()), key(repo.status().unwrap()));
        assert_eq!(
            key(repo.status_paths_cancellable(&[dir.join("a.txt")], &live).unwrap()),
            key(repo.status_paths(&[dir.join("a.txt")]).unwrap())
        );
    }

    #[test]
    fn a_flood_of_untracked_files_is_named_by_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        committed_repo(dir);
        std::fs::write(dir.join("a.txt"), "edited\n").unwrap();
        std::fs::write(dir.join("new.txt"), "n\n").unwrap();
        std::fs::create_dir_all(dir.join("home/deep")).unwrap();
        for i in 0..=UNTRACKED_LIMIT {
            std::fs::write(dir.join(format!("home/deep/{i}.txt")), "x").unwrap();
        }
        let repo = trusted_repo(dir);
        let listed = |rows: IdeResult<Vec<FileStatus>>| -> Vec<(String, Option<ChangeKind>)> {
            rows.unwrap().into_iter().map(|f| (f.rel_path, f.unstaged)).collect()
        };
        let folded = [
            ("a.txt".to_owned(), Some(ChangeKind::Modified)),
            ("home/".to_owned(), Some(ChangeKind::Untracked)),
            ("new.txt".to_owned(), Some(ChangeKind::Untracked)),
        ];
        for cli in [false, true] {
            repo.set_cli_status(cli);
            assert_eq!(listed(repo.status()), folded, "cli={cli}");
            // Files saved below the folder don't come back one by one.
            assert_eq!(listed(repo.status_paths(&[dir.join("home/deep/1.txt")])), folded[1..2], "cli={cli}");
            assert_eq!(listed(repo.status_paths(&[dir.join("home")])), folded[1..2], "cli={cli}");
            assert_eq!(listed(repo.status_paths(&[dir.join("new.txt")])), folded[2..], "cli={cli}");
        }

        // The folder's row stages everything below it.
        repo.stage(&[dir.join("home/")]).unwrap();
        let staged = repo.status().unwrap().iter().filter(|f| f.staged == Some(ChangeKind::Added)).count();
        assert_eq!(staged, UNTRACKED_LIMIT + 1);
        repo.unstage(&[dir.join("home/")]).unwrap();
        assert_eq!(listed(repo.status()), folded);

        // Few enough again: every file is listed, by scoped reads too.
        std::fs::remove_dir_all(dir.join("home/deep")).unwrap();
        std::fs::write(dir.join("home/one.txt"), "x").unwrap();
        for cli in [false, true] {
            repo.set_cli_status(cli);
            assert_eq!(listed(repo.status())[1].0, "home/one.txt", "cli={cli}");
            assert_eq!(listed(repo.status_paths(&[dir.join("home/one.txt")]))[0].0, "home/one.txt", "cli={cli}");
        }
    }

    /// A committed repository that ignores `build/`, with an untracked `new.txt`, and a folder
    /// outside it for links to point at.
    #[cfg(windows)]
    fn repo_ignoring_build(tmp: &Path) -> (PathBuf, PathBuf) {
        let (dir, target) = (tmp.join("repo"), tmp.join("target"));
        std::fs::create_dir_all(dir.join("pkg")).unwrap();
        std::fs::create_dir(&target).unwrap();
        std::fs::write(target.join("a.txt"), "a\n").unwrap();
        std::fs::write(dir.join(".gitignore"), "build/\n").unwrap();
        committed_repo(&dir);
        std::fs::write(dir.join("new.txt"), "n\n").unwrap();
        (dir, target)
    }

    #[cfg(windows)]
    fn junction(link: &Path, target: &Path) {
        let out = Command::new("cmd").args(["/C", "mklink", "/J"]).arg(link).arg(target).output().unwrap();
        assert!(out.status.success(), "mklink /J: {}", String::from_utf8_lossy(&out.stderr));
    }

    #[cfg(windows)]
    fn listed(rows: IdeResult<Vec<FileStatus>>) -> Vec<String> {
        rows.unwrap().into_iter().map(|f| f.rel_path).collect()
    }

    #[cfg(windows)]
    fn untracked_by_git(dir: &Path) -> Vec<String> {
        let args = ["ls-files", "--others", "--exclude-standard"];
        let out = Command::new("git").current_dir(dir).args(args).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap().lines().map(str::to_owned).collect()
    }

    #[cfg(windows)]
    #[test]
    fn a_junction_ignored_as_a_directory_is_not_listed() {
        let tmp = tempfile::tempdir().unwrap();
        let (dir, target) = repo_ignoring_build(tmp.path());
        junction(&dir.join("build"), &target);
        junction(&dir.join("pkg").join("build"), &target);

        let repo = trusted_repo(&dir);
        assert_eq!(untracked_by_git(&dir), ["new.txt"]);
        assert_eq!(listed(repo.status()), ["new.txt"]);
        assert!(listed(repo.status_paths(&[dir.join("build")])).is_empty());
        assert!(listed(repo.status_paths(&[dir.join("pkg")])).is_empty());
        // Gitoxide answered: such a junction must not cost a `git` process on every refresh.
        assert!(gix_status(&repo, &IgnoredNames::default()).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn a_junction_that_is_not_ignored_lists_the_changes_in_it() {
        let tmp = tempfile::tempdir().unwrap();
        let (dir, target) = repo_ignoring_build(tmp.path());
        std::fs::write(target.join("same.txt"), "same\n").unwrap();
        junction(&dir.join("linked"), &target);
        for args in
            [&["add", "linked"][..], &["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "l"]]
        {
            assert!(Command::new("git").current_dir(&dir).args(args).status().unwrap().success());
        }
        std::fs::write(target.join("a.txt"), "changed\n").unwrap();
        std::fs::create_dir(target.join("build")).unwrap();
        std::fs::write(target.join("build/ignored.txt"), "i\n").unwrap();
        std::fs::write(target.join("b.txt"), "b\n").unwrap();

        let repo = trusted_repo(&dir);
        let changes = |rows: IdeResult<Vec<FileStatus>>| -> Vec<_> {
            rows.unwrap().into_iter().map(|f| (f.rel_path, f.unstaged.unwrap())).collect()
        };
        let modified = ("linked/a.txt".to_owned(), ChangeKind::Modified);
        let added = ("linked/b.txt".to_owned(), ChangeKind::Untracked);
        let new = ("new.txt".to_owned(), ChangeKind::Untracked);
        assert_eq!(changes(repo.status()), [modified.clone(), added.clone(), new.clone()]);
        // A refresh of paths in it, alone and with one outside it.
        assert_eq!(changes(repo.status_paths(&[dir.join("linked")])), [modified.clone(), added]);
        assert_eq!(changes(repo.status_paths(&[dir.join("linked/a.txt"), dir.join("new.txt")])), [modified, new]);
    }

    /// Git takes a symlink for a file, which a `build/` rule does not match.
    #[cfg(windows)]
    #[test]
    fn a_directory_symlink_is_listed_despite_a_directory_rule() {
        let tmp = tempfile::tempdir().unwrap();
        let (dir, target) = repo_ignoring_build(tmp.path());
        // Without Developer Mode or elevation Windows refuses to create one.
        if let Err(e) = std::os::windows::fs::symlink_dir(&target, dir.join("build")) {
            eprintln!("skipped: {e}");
            return;
        }

        assert_eq!(untracked_by_git(&dir), ["build", "new.txt"]);
        assert_eq!(listed(trusted_repo(&dir).status()), ["build", "new.txt"]);
    }
}

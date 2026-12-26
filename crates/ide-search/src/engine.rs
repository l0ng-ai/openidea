//! Parallel walk + per-file search.

use crate::iter::for_each_match;
use crate::line::line_matches;
use crate::mask::FileMask;
use crate::pattern::ScopePattern;
use crate::query::{Compiled, line_terminator};
use crate::{
    FileMatches, LineMatch, LiteralRange, Literals, PathFilter, SearchContext, SearchPriority, SearchScope,
    SearchSummary, TextSource,
};
use grep_regex::RegexMatcher;
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkMatch};
use ide_core::{CancellationToken, IdeError, IdeResult};
use ignore::{IncrementalIgnore, WalkBuilder, WalkState};
use std::borrow::Cow;
use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering::Relaxed};
use std::time::Instant;

pub(crate) const DEFAULT_MAX_MATCHES: u32 = 10_000;
/// Default worker thread count when `available_parallelism` is unavailable.
const DEFAULT_THREADS: usize = 4;
/// Upper bound on concurrent search worker threads.
const MAX_THREADS: usize = 12;
/// Maximum cumulative relative-path bytes buffered in the deferred non-priority wave before
/// switching to a bounded-memory second walk for non-priority files.
const MAX_DEFERRED_BYTES: usize = 32 * 1024 * 1024;
/// Stack buffer limit for ASCII lowercasing of relative paths in [`VisitedSet`].
#[cfg(any(target_os = "windows", target_os = "macos"))]
const MAX_STACK_REL_LEN: usize = 256;
/// How many matched lines a sink handles between cancellation-token checks
/// (reads from disk check on every buffer refill).
const CANCEL_CHECK_LINES: u32 = 256;
/// How many matches a file keeps before claiming them from the shared budget: each file
/// searched in parallel holds about this many unclaimed matches at most, not up to the whole budget.
const CLAIM_BATCH: u32 = 64;
/// Bytes at the start of a text that the searcher checks for binary content up front.
const BINARY_HEAD_LEN: usize = 64 * 1024;
/// Files longer than this hold no text the parser takes, whatever their encoding (UTF-16 halves
/// the bytes of ASCII text, nothing else comes close): their comments and strings are not looked for.
const MAX_LITERALS_FILE_BYTES: u64 = 2 * crate::MAX_LITERALS_TEXT_BYTES as u64;

pub(crate) struct Request<'a> {
    pub root: &'a Path,
    pub scope: &'a SearchScope,
    pub compiled: Compiled,
    pub mask: FileMask,
    pub pattern: Option<ScopePattern>,
    pub filter: Option<PathFilter<'a>>,
    pub context: SearchContext,
    pub literals: Option<Literals<'a>>,
    pub max_matches: u32,
    /// Skip what `.gitignore` / `.ignore` / `info/exclude` leave out.
    pub ignore_rules: bool,
    /// Files longer than this are not searched.
    pub max_file_bytes: Option<u64>,
    pub text: TextSource<'a>,
    pub priority: Option<SearchPriority<'a>>,
    pub cancel: &'a CancellationToken,
    pub on_file: &'a (dyn Fn(FileMatches) + Sync),
}

/// Shared state of one search across worker threads.
struct Control<'a> {
    cancel: &'a CancellationToken,
    stop: AtomicBool,
    cancelled: AtomicBool,
    limit_hit: AtomicBool,
    matches: AtomicU32,
    files: AtomicU32,
    max: u32,
    whole_word: bool,
}

impl Control<'_> {
    /// Cheap check of the shared stop flag only.
    #[inline]
    fn stopped(&self) -> bool {
        self.stop.load(Relaxed)
    }

    /// Also polls the cancellation token (which takes a lock).
    fn should_stop(&self) -> bool {
        self.stopped() || self.cancel_requested()
    }

    /// Polls the cancellation token only: a search stopped by its match limit is not cancelled.
    fn cancel_requested(&self) -> bool {
        if self.cancel.is_cancelled() {
            self.cancelled.store(true, Relaxed);
            self.stop.store(true, Relaxed);
            return true;
        }
        false
    }

    fn remaining(&self) -> u32 {
        self.max.saturating_sub(self.matches.load(Relaxed))
    }

    /// Atomically claims up to `n` matches from the global budget.
    fn reserve(&self, n: u32) -> u32 {
        let mut cur = self.matches.load(Relaxed);
        loop {
            let granted = n.min(self.max.saturating_sub(cur));
            if granted == 0 {
                break 0;
            }
            match self.matches.compare_exchange_weak(cur, cur + granted, Relaxed, Relaxed) {
                Ok(_) => break granted,
                Err(actual) => cur = actual,
            }
        }
    }

    /// Returns matches claimed for a file whose matches are then dropped.
    fn release(&self, n: u32) {
        self.matches.fetch_sub(n, Relaxed);
    }
}

struct Ctx<'a> {
    root: &'a Path,
    mask: &'a FileMask,
    pattern: Option<&'a ScopePattern>,
    filter: Option<PathFilter<'a>>,
    context: SearchContext,
    literals: Option<Literals<'a>>,
    max_file_bytes: Option<u64>,
    skip_known_binary: bool,
    text: TextSource<'a>,
    on_file: &'a (dyn Fn(FileMatches) + Sync),
    ctl: Control<'a>,
}

pub(crate) fn run(req: Request<'_>) -> IdeResult<SearchSummary> {
    let started = Instant::now();
    let roots = roots(req.root, req.scope)?;
    let skip_known_binary = !matches!(req.scope, SearchScope::Files { .. }) && !req.mask.has_include();
    let ctx = Ctx {
        root: req.root,
        mask: &req.mask,
        pattern: req.pattern.as_ref(),
        filter: req.filter,
        context: req.context,
        literals: if req.context == SearchContext::Any { None } else { req.literals },
        max_file_bytes: req.max_file_bytes,
        skip_known_binary,
        text: req.text,
        on_file: req.on_file,
        ctl: Control {
            cancel: req.cancel,
            stop: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
            limit_hit: AtomicBool::new(false),
            matches: AtomicU32::new(0),
            files: AtomicU32::new(0),
            max: if req.max_matches == 0 { DEFAULT_MAX_MATCHES } else { req.max_matches },
            whole_word: req.compiled.whole_word,
        },
    };
    let searcher_builder = searcher_builder(&req.compiled);
    let matcher = &req.compiled.matcher;

    // Explicitly listed files that only exist as unsaved buffers.
    let mut on_disk = Vec::with_capacity(roots.len());
    for path in roots {
        if !path.exists() && matches!(req.scope, SearchScope::Files { .. }) {
            let mut searcher = searcher_builder.build();
            ctx.search_file(&path, matcher, &mut searcher);
        } else {
            on_disk.push(path);
        }
    }

    if !ctx.ctl.should_stop() {
        let read_parent_ignore_files = reads_parent_ignore_files(req.scope, &on_disk);
        let priority = (!matches!(req.scope, SearchScope::Files { .. })).then_some(req.priority).flatten();
        let mut visited = VisitedSet::new(ctx.root);
        let scope_root = on_disk.first().filter(|r| r.file_name() != Some(OsStr::new(".git")));
        let base_matcher = priority
            .as_ref()
            .filter(|p| !p.open_files.is_empty() || !p.indexed_priority_files.is_empty())
            .and(scope_root)
            .filter(|_| req.ignore_rules)
            .map(|root| build_ignore_matcher(root, read_parent_ignore_files));

        // Wave 0: open editor buffers within the scope (already in memory).
        if let Some(priority) = &priority
            && !priority.open_files.is_empty()
            && let Some(scope_root) = scope_root
        {
            let mut validator = DirValidator::new(scope_root, base_matcher.clone());
            let mut searcher = searcher_builder.build();
            for path in priority.open_files {
                if ctx.ctl.should_stop() {
                    break;
                }
                let Some(rel_to_scope) = safe_rel_to_scope(scope_root, path) else { continue };
                if ide_vfs::is_archive_file(path) {
                    continue;
                }
                let normalized = if path.starts_with(scope_root) {
                    Cow::Borrowed(path.as_path())
                } else {
                    Cow::Owned(scope_root.join(&rel_to_scope))
                };
                if ctx.skip_known_binary
                    && crate::binary::is_known_binary_file(&normalized)
                    && (ctx.text.overlay)(&normalized).is_none()
                {
                    continue;
                }
                let rel = rel_path(ctx.root, &normalized);
                if !ctx.accepts(&rel, &normalized) || visited.contains_rel(&rel) {
                    continue;
                }
                let parent_rel = rel_to_scope.parent().unwrap_or_else(|| Path::new(""));
                if !validator.dir_allowed(parent_rel) {
                    continue;
                }
                // Only prioritize real non-symlink files on disk, matching `walk_files`.
                if !std::fs::symlink_metadata(&normalized).is_ok_and(|m| m.file_type().is_file()) {
                    continue;
                }
                visited.insert_rel(&rel);
                ctx.search_accepted_file(&normalized, rel, matcher, &mut searcher);
            }
        }

        // Wave 1: pre-discovered priority files (e.g. source code from the project index),
        // searched in parallel without waiting for a full directory walk. Ancestor symlink/ignore
        // checks and leaf regular-file checks run inside the parallel workers so Wave 1 streams
        // immediately without serial disk I/O upfront.
        if !ctx.ctl.should_stop()
            && !ctx.mask.has_include()
            && let Some(priority) = &priority
            && !priority.indexed_priority_files.is_empty()
            && let Some(scope_root) = scope_root
        {
            let mut wave1: Vec<(Cow<'_, Path>, PathBuf, String)> =
                Vec::with_capacity(priority.indexed_priority_files.len());
            for path in priority.indexed_priority_files {
                if ctx.ctl.should_stop() {
                    break;
                }
                let Some(rel_to_scope) = safe_rel_to_scope(scope_root, path) else { continue };
                if ide_vfs::is_archive_file(path) {
                    continue;
                }
                let normalized = if path.starts_with(scope_root) {
                    Cow::Borrowed(path.as_path())
                } else {
                    Cow::Owned(scope_root.join(&rel_to_scope))
                };
                if ctx.skip_known_binary
                    && crate::binary::is_known_binary_file(&normalized)
                    && (ctx.text.overlay)(&normalized).is_none()
                {
                    continue;
                }
                let rel = rel_path(ctx.root, &normalized);
                if !ctx.accepts(&rel, &normalized) || visited.contains_rel(&rel) {
                    continue;
                }
                visited.insert_rel(&rel);
                wave1.push((normalized, rel_to_scope, rel));
            }
            search_wave1_parallel(&ctx, scope_root, base_matcher.as_ref(), &wave1, matcher, &searcher_builder);
        }

        // Wave 2: full directory walk for everything not yet searched. When `defer_non_priority`
        // is set (and no positive include mask is configured), search high-priority files
        // immediately during the walk and defer others (up to `MAX_DEFERRED_BYTES`) to a final
        // parallel pass so code still streams first. If the buffer cap is exceeded, fall back to
        // a bounded-memory walk of non-priority files after the priority pass completes.
        if !ctx.ctl.should_stop() {
            let defer_non_priority =
                priority.as_ref().and_then(|p| if !ctx.mask.has_include() { p.defer_non_priority } else { None });
            let deferred = Mutex::new(Vec::<String>::new());
            let deferred_bytes = AtomicUsize::new(0);
            let deferred_overflowed = AtomicBool::new(false);
            let visited = &visited;
            walk_files(
                &on_disk,
                req.ignore_rules,
                read_parent_ignore_files,
                &|path| ctx.mask.has_directory_exclusions() && ctx.mask.excludes_dir(&rel_path(ctx.root, path)),
                || {
                    let mut searcher = searcher_builder.build();
                    let matcher = matcher.clone();
                    let ctx = &ctx;
                    let deferred_bytes = &deferred_bytes;
                    let deferred_overflowed = &deferred_overflowed;
                    let mut local_deferred = DeferGuard {
                        local: Vec::new(),
                        shared: &deferred,
                        ctl: &ctx.ctl,
                        overflowed: deferred_overflowed,
                    };
                    Box::new(move |path| {
                        if ctx.ctl.should_stop() {
                            return WalkState::Quit;
                        }
                        if ctx.skip_known_binary && crate::binary::is_known_binary_file(path) {
                            return WalkState::Continue;
                        }
                        let rel = rel_path(ctx.root, path);
                        if !visited.is_empty() && visited.contains_rel(&rel) {
                            return WalkState::Continue;
                        }
                        if !ctx.accepts(&rel, path) {
                            return WalkState::Continue;
                        }
                        if let Some(is_priority) = defer_non_priority
                            && !is_priority(path)
                        {
                            if !deferred_overflowed.load(Relaxed) {
                                let bytes = rel.len();
                                let prev = deferred_bytes.fetch_add(bytes, Relaxed);
                                if prev.saturating_add(bytes) <= MAX_DEFERRED_BYTES {
                                    local_deferred.local.push(rel);
                                } else {
                                    deferred_overflowed.store(true, Relaxed);
                                    local_deferred.local.clear();
                                }
                            }
                            return WalkState::Continue;
                        }
                        ctx.search_accepted_file(path, rel, &matcher, &mut searcher);
                        if ctx.ctl.stopped() { WalkState::Quit } else { WalkState::Continue }
                    })
                },
            );
            if let Some(is_priority) = defer_non_priority
                && !ctx.ctl.should_stop()
            {
                if deferred_overflowed.load(Relaxed) {
                    drop(deferred);
                    // Bounded-memory pass for non-priority files: every `is_priority` file and
                    // every `visited` file was already searched above.
                    walk_files(
                        &on_disk,
                        req.ignore_rules,
                        read_parent_ignore_files,
                        &|path| ctx.mask.has_directory_exclusions() && ctx.mask.excludes_dir(&rel_path(ctx.root, path)),
                        || {
                            let mut searcher = searcher_builder.build();
                            let matcher = matcher.clone();
                            let ctx = &ctx;
                            Box::new(move |path| {
                                if ctx.ctl.should_stop() {
                                    return WalkState::Quit;
                                }
                                if (ctx.skip_known_binary && crate::binary::is_known_binary_file(path))
                                    || is_priority(path)
                                {
                                    return WalkState::Continue;
                                }
                                let rel = rel_path(ctx.root, path);
                                if (!visited.is_empty() && visited.contains_rel(&rel)) || !ctx.accepts(&rel, path) {
                                    return WalkState::Continue;
                                }
                                ctx.search_accepted_file(path, rel, &matcher, &mut searcher);
                                if ctx.ctl.stopped() { WalkState::Quit } else { WalkState::Continue }
                            })
                        },
                    );
                } else {
                    let deferred = deferred.into_inner().unwrap_or_else(|e| e.into_inner());
                    search_deferred_parallel(&ctx, &deferred, matcher, &searcher_builder);
                }
            }
        }
    }

    let cancelled = ctx.ctl.cancelled.load(Relaxed) || req.cancel.is_cancelled();
    Ok(SearchSummary {
        files: ctx.ctl.files.load(Relaxed),
        matches: ctx.ctl.matches.load(Relaxed),
        limit_hit: ctx.ctl.limit_hit.load(Relaxed),
        library_limit_hit: false,
        cancelled,
        elapsed_ms: u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX),
    })
}

fn searcher_builder(compiled: &Compiled) -> SearcherBuilder {
    let mut builder = SearcherBuilder::new();
    builder
        .line_terminator(line_terminator())
        .line_number(true)
        .multi_line(compiled.multi_line)
        .heap_limit(Some(crate::MAX_SEARCH_BUFFER_BYTES))
        .binary_detection(BinaryDetection::quit(0));
    builder
}

/// Search a supplied text without resolving it as a disk path. The caller has
/// already bounded and decoded it. Reuse FileSink's line offsets, whole-word
/// policy, context filtering, match budget and cancellation checks.
pub(crate) fn bounded_text_matches(
    compiled: &Compiled,
    context: SearchContext,
    path: &Path,
    text: &str,
    literals: Option<Literals<'_>>,
    remaining: u32,
    cancel: &CancellationToken,
) -> Vec<LineMatch> {
    if remaining == 0 || cancel.is_cancelled() || text.contains('\0') {
        return Vec::new();
    }
    let ctl = Control {
        cancel,
        stop: AtomicBool::new(false),
        cancelled: AtomicBool::new(false),
        limit_hit: AtomicBool::new(false),
        matches: AtomicU32::new(0),
        files: AtomicU32::new(0),
        max: remaining,
        whole_word: compiled.whole_word,
    };
    let text = without_bom(text);
    let ranges = if context == SearchContext::Any {
        None
    } else {
        let ranges = literals.and_then(|f| f(path, text));
        if ranges.is_none() && context.needs_literals() {
            return Vec::new();
        }
        Some(ranges.unwrap_or_default())
    };
    let lone_crs = LoneCrs::default();
    lone_crs.note(text.as_bytes());
    let context = ranges.as_ref().map(|r| (context, r.as_slice(), text));
    let mut sink = FileSink::new(&compiled.matcher, &ctl, context, &lone_crs);
    let result = searcher_builder(compiled).build().search_slice(&compiled.matcher, text.as_bytes(), &mut sink);
    if result.is_err() || sink.binary || cancel.is_cancelled() {
        return Vec::new();
    }
    sink.settle();
    sink.lines
}

/// What a search without a match limit reports on `lines` of `text`.
pub(crate) fn text_matches(
    compiled: &Compiled,
    text: &str,
    lines: &HashSet<u32>,
    context: Option<(SearchContext, &[LiteralRange])>,
) -> Vec<LineMatch> {
    let ctl = Control {
        cancel: &CancellationToken::new(),
        stop: AtomicBool::new(false),
        cancelled: AtomicBool::new(false),
        limit_hit: AtomicBool::new(false),
        matches: AtomicU32::new(0),
        files: AtomicU32::new(0),
        max: u32::MAX,
        whole_word: compiled.whole_word,
    };
    // The text of a document has none.
    let lone_crs = LoneCrs::default();
    let context = context.map(|(context, literals)| (context, literals, without_bom(text)));
    let mut sink = FileSink { wanted: Some(lines), ..FileSink::new(&compiled.matcher, &ctl, context, &lone_crs) };
    if let Err(err) = searcher_builder(compiled).build().search_slice(&compiled.matcher, text.as_bytes(), &mut sink) {
        tracing::debug!("search text: {err}");
    }
    sink.lines
}

/// Whether a walk of `roots` applies the ignore files above them. A directory scope on a
/// folder those files exclude (Find in Files on `venv/pkg` with `venv/` ignored) searches all
/// of it, minding only the ignore files inside it; any other folder keeps the project's rules.
pub(crate) fn reads_parent_ignore_files(scope: &SearchScope, roots: &[PathBuf]) -> bool {
    !(matches!(scope, SearchScope::Directory { .. }) && roots.iter().any(|root| ignored_by_ancestors(root)))
}

/// Whether the ignore files above `dir` exclude it: listing its parent with them leaves it out.
fn ignored_by_ancestors(dir: &Path) -> bool {
    let Some(parent) = dir.parent() else { return false };
    if !dir.is_dir() {
        return false;
    }
    !WalkBuilder::new(parent)
        .hidden(false)
        .max_depth(Some(1))
        .require_git(ide_core::ignored::inside_git_repo(parent))
        .build()
        .flatten()
        .any(|entry| entry.path() == dir)
}

/// Compares two path components, case-insensitively on Windows and macOS to match filesystem
/// and [`FileMask`] semantics.
fn components_eq(a: Component<'_>, b: Component<'_>) -> bool {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        if let (Some(a), Some(b)) = (a.as_os_str().to_str(), b.as_os_str().to_str())
            && (a.eq_ignore_ascii_case(b) || a.to_lowercase() == b.to_lowercase())
        {
            return true;
        }
    }
    a == b
}

/// Strips `scope_root` from `path` and rejects `.git` (both as `scope_root` and as any descendant
/// component), empty relative paths, and non-normal components (`..`, `.`, prefixes).
fn safe_rel_to_scope(scope_root: &Path, path: &Path) -> Option<PathBuf> {
    if scope_root.file_name() == Some(OsStr::new(".git")) {
        return None;
    }
    let mut scope_comps = scope_root.components();
    let mut path_comps = path.components();
    for sc in &mut scope_comps {
        let pc = path_comps.next()?;
        if !components_eq(sc, pc) {
            return None;
        }
    }
    let mut rel = PathBuf::new();
    for comp in path_comps {
        match comp {
            Component::Normal(name) if name != ".git" => rel.push(name),
            _ => return None,
        }
    }
    (!rel.as_os_str().is_empty()).then_some(rel)
}

/// Deduplicates files across search waves by `/`-separated project-relative path. An open document
/// may be spelled in another case than the file on disk, so on Windows and macOS paths differing
/// only in case are the same when they name one file: a case-sensitive folder (WSL, a
/// case-sensitive volume) can hold both `Foo.c` and `foo.c`.
struct VisitedSet<'a> {
    root: &'a Path,
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    spellings: HashMap<String, Vec<String>>,
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    rels: HashSet<String>,
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
impl<'a> VisitedSet<'a> {
    fn new(root: &'a Path) -> Self {
        Self { root, spellings: HashMap::new() }
    }

    fn is_empty(&self) -> bool {
        self.spellings.is_empty()
    }

    fn insert_rel(&mut self, rel: &str) {
        self.spellings.entry(rel.to_lowercase()).or_default().push(rel.to_owned());
    }

    fn contains_rel(&self, rel: &str) -> bool {
        if rel.len() <= MAX_STACK_REL_LEN && rel.is_ascii() {
            let mut buf = [0u8; MAX_STACK_REL_LEN];
            for (dst, &src) in buf.iter_mut().zip(rel.as_bytes()) {
                *dst = src.to_ascii_lowercase();
            }
            let lower = std::str::from_utf8(&buf[..rel.len()]).unwrap_or_default();
            return self.names_one_of(rel, self.spellings.get(lower));
        }
        self.names_one_of(rel, self.spellings.get(&rel.to_lowercase()))
    }

    fn names_one_of(&self, rel: &str, spellings: Option<&Vec<String>>) -> bool {
        let Some(spellings) = spellings else { return false };
        if spellings.iter().any(|s| s == rel) {
            return true;
        }
        let real = |rel: &str| ide_core::canonicalize(self.root.join(rel)).ok();
        let file = real(rel);
        file.is_some() && spellings.iter().any(|s| real(s) == file)
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
impl<'a> VisitedSet<'a> {
    fn new(root: &'a Path) -> Self {
        Self { root, rels: HashSet::new() }
    }

    fn is_empty(&self) -> bool {
        self.rels.is_empty()
    }

    fn insert_rel(&mut self, rel: &str) {
        let _ = self.root;
        self.rels.insert(rel.to_owned());
    }

    fn contains_rel(&self, rel: &str) -> bool {
        self.rels.contains(rel)
    }
}

/// Builds a reusable [`IncrementalIgnore`] matcher configured identically to [`walk_files`].
fn build_ignore_matcher(scope_root: &Path, read_parent_ignore_files: bool) -> IncrementalIgnore {
    WalkBuilder::new(scope_root)
        .hidden(false)
        .ignore(true)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .parents(read_parent_ignore_files)
        .require_git(ide_core::ignored::inside_git_repo(scope_root))
        .build_matchers()
        .pop()
        .expect("one scope root")
}

/// Validates ancestor directories of Wave 0 / Wave 1 paths against symlinked folders and ignore
/// rules, reusing one [`IncrementalIgnore`] matcher and caching each unique directory once.
struct DirValidator<'a> {
    scope_root: &'a Path,
    matcher: Option<IncrementalIgnore>,
    cache: HashMap<PathBuf, bool>,
}

impl<'a> DirValidator<'a> {
    fn new(scope_root: &'a Path, matcher: Option<IncrementalIgnore>) -> Self {
        Self { scope_root, matcher, cache: HashMap::new() }
    }

    /// Whether `rel_dir` (relative to `scope_root`, normal components only) consists solely of
    /// real non-symlink directories not ignored by ignore files.
    fn dir_allowed(&mut self, rel_dir: &Path) -> bool {
        if rel_dir.as_os_str().is_empty() {
            return true;
        }
        if let Some(&allowed) = self.cache.get(rel_dir) {
            return allowed;
        }
        let parent_ok = rel_dir.parent().is_none_or(|p| self.dir_allowed(p));
        let allowed = if !parent_ok {
            false
        } else {
            let full = self.scope_root.join(rel_dir);
            let is_real_dir = std::fs::symlink_metadata(&full).is_ok_and(|m| m.file_type().is_dir());
            if !is_real_dir {
                false
            } else if let Some(matcher) = &mut self.matcher {
                !matcher.matched(rel_dir, true).is_ignore()
            } else {
                true
            }
        };
        self.cache.insert(rel_dir.to_path_buf(), allowed);
        allowed
    }
}

/// Flushes a walker thread's deferred relative paths into the shared list once the walk finishes.
struct DeferGuard<'a> {
    local: Vec<String>,
    shared: &'a Mutex<Vec<String>>,
    ctl: &'a Control<'a>,
    overflowed: &'a AtomicBool,
}

impl Drop for DeferGuard<'_> {
    fn drop(&mut self) {
        if !self.local.is_empty() && !self.ctl.stopped() && !self.overflowed.load(Relaxed) {
            self.shared.lock().unwrap_or_else(|e| e.into_inner()).append(&mut self.local);
        }
    }
}

/// Searches Wave 1 pre-discovered priority files in parallel, validating ancestor directories
/// (symlinks & ignore rules) and leaf file types inside the worker threads.
fn search_wave1_parallel(
    ctx: &Ctx<'_>,
    scope_root: &Path,
    base_matcher: Option<&IncrementalIgnore>,
    items: &[(Cow<'_, Path>, PathBuf, String)],
    matcher: &RegexMatcher,
    searcher_builder: &SearcherBuilder,
) {
    if items.is_empty() || ctx.ctl.should_stop() {
        return;
    }
    let threads =
        std::thread::available_parallelism().map_or(DEFAULT_THREADS, |n| n.get()).min(MAX_THREADS).min(items.len());
    let run_one = |validator: &mut DirValidator<'_>,
                   path: &Path,
                   rel_to_scope: &Path,
                   rel: &str,
                   matcher: &RegexMatcher,
                   searcher: &mut Searcher| {
        let parent_rel = rel_to_scope.parent().unwrap_or_else(|| Path::new(""));
        if !validator.dir_allowed(parent_rel) {
            return;
        }
        if !std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_file()) {
            return;
        }
        ctx.search_accepted_file(path, rel.to_owned(), matcher, searcher);
    };
    if threads <= 1 {
        let mut validator = DirValidator::new(scope_root, base_matcher.cloned());
        let mut searcher = searcher_builder.build();
        for (path, rel_to_scope, rel) in items {
            if ctx.ctl.should_stop() {
                break;
            }
            run_one(&mut validator, path, rel_to_scope, rel, matcher, &mut searcher);
        }
        return;
    }
    let next = AtomicUsize::new(0);
    std::thread::scope(|s| {
        for _ in 0..threads {
            let next = &next;
            let worker_matcher = base_matcher.cloned();
            s.spawn(move || {
                let mut validator = DirValidator::new(scope_root, worker_matcher);
                let mut searcher = searcher_builder.build();
                let matcher = matcher.clone();
                loop {
                    if ctx.ctl.should_stop() {
                        break;
                    }
                    let i = next.fetch_add(1, Relaxed);
                    let Some((path, rel_to_scope, rel)) = items.get(i) else { break };
                    run_one(&mut validator, path, rel_to_scope, rel, &matcher, &mut searcher);
                }
            });
        }
    });
}

/// Searches already-filtered deferred relative paths in parallel, stopping on cancel or match limit.
fn search_deferred_parallel(
    ctx: &Ctx<'_>,
    rels: &[String],
    matcher: &RegexMatcher,
    searcher_builder: &SearcherBuilder,
) {
    if rels.is_empty() || ctx.ctl.should_stop() {
        return;
    }
    let threads =
        std::thread::available_parallelism().map_or(DEFAULT_THREADS, |n| n.get()).min(MAX_THREADS).min(rels.len());
    if threads <= 1 {
        let mut searcher = searcher_builder.build();
        for rel in rels {
            if ctx.ctl.should_stop() {
                break;
            }
            let path = ctx.root.join(rel);
            ctx.search_accepted_file(&path, rel.clone(), matcher, &mut searcher);
        }
        return;
    }
    let next = AtomicUsize::new(0);
    std::thread::scope(|s| {
        for _ in 0..threads {
            let next = &next;
            s.spawn(move || {
                let mut searcher = searcher_builder.build();
                let matcher = matcher.clone();
                loop {
                    if ctx.ctl.should_stop() {
                        break;
                    }
                    let i = next.fetch_add(1, Relaxed);
                    let Some(rel) = rels.get(i) else { break };
                    let path = ctx.root.join(rel);
                    ctx.search_accepted_file(&path, rel.clone(), &matcher, &mut searcher);
                }
            });
        }
    });
}

/// A per-thread file visitor of [`walk_files`].
pub(crate) type VisitFile<'s> = Box<dyn FnMut(&Path) -> WalkState + Send + 's>;

/// Visits the files below `roots` (and the roots that are files) in parallel,
/// the way IDEA's project scope sees them: directories ignored by
/// `.gitignore` / `.ignore` / `info/exclude` are skipped with everything in
/// them, while ignored files elsewhere (`.env`) and hidden files and folders
/// (`.github`, `.eslintrc`) are visited. `.git`, symlinks and archives (jar,
/// zip: browsed, not searched) are never visited. Without `ignore_rules` the
/// ignored directories are visited too.
pub(crate) fn walk_files<'s>(
    roots: &[PathBuf],
    ignore_rules: bool,
    read_parent_ignore_files: bool,
    skip_dir: &'s (dyn Fn(&Path) -> bool + Sync),
    mut visitor: impl FnMut() -> VisitFile<'s> + Send,
) {
    let Some((first, rest)) = roots.split_first() else { return };
    let mut walk = WalkBuilder::new(first);
    for path in rest {
        walk.add(path);
    }
    walk.hidden(false)
        .ignore(ignore_rules)
        .git_ignore(ignore_rules)
        .git_global(ignore_rules)
        .git_exclude(ignore_rules)
        .parents(ignore_rules && read_parent_ignore_files)
        .require_git(ide_core::ignored::inside_git_repo(first))
        .follow_links(false)
        .threads(std::thread::available_parallelism().map_or(DEFAULT_THREADS, |n| n.get()).min(MAX_THREADS))
        .filter_entry(|e| e.file_name() != ".git");
    walk.build_parallel().run(|| {
        let mut visit = visitor();
        Box::new(move |entry| {
            let entry = match entry {
                Ok(entry) => entry,
                Err(err) => {
                    tracing::debug!("search walk: {err}");
                    return WalkState::Continue;
                }
            };
            let Some(file_type) = entry.file_type() else { return WalkState::Continue };
            if file_type.is_dir() {
                if skip_dir(entry.path()) {
                    return WalkState::Skip;
                }
                // The walker drops ignored files unseen, so the files of every walked
                // directory come from listing it; the walker only picks the directories.
                let Ok(children) = std::fs::read_dir(entry.path()) else { return WalkState::Continue };
                for child in children.flatten() {
                    let path = child.path();
                    if child.file_name() != ".git"
                        && child.file_type().is_ok_and(|t| t.is_file())
                        && !ide_vfs::is_archive_file(&path)
                        && matches!(visit(&path), WalkState::Quit)
                    {
                        return WalkState::Quit;
                    }
                }
                WalkState::Continue
            } else if file_type.is_file() && entry.depth() == 0 && !ide_vfs::is_archive_file(entry.path()) {
                // A root that is a file (an explicit file list); files below roots come from listings.
                visit(entry.path())
            } else {
                WalkState::Continue
            }
        })
    });
}

/// Walk roots for a scope; relative paths are resolved against `root`.
pub(crate) fn roots(root: &Path, scope: &SearchScope) -> IdeResult<Vec<PathBuf>> {
    let dir = |path: &Path| -> IdeResult<PathBuf> {
        let path = root.join(path);
        if path.is_dir() {
            Ok(path)
        } else {
            Err(IdeError::not_found(format!("directory not found: {}", path.display())))
        }
    };
    Ok(match scope {
        SearchScope::Project
        | SearchScope::ProjectAndLibraries
        | SearchScope::FileSet { .. }
        | SearchScope::Pattern { .. } => vec![dir(Path::new(""))?],
        SearchScope::Directory { path } => vec![dir(path)?],
        SearchScope::Files { paths } => {
            let mut out: Vec<PathBuf> = Vec::with_capacity(paths.len());
            for path in paths {
                let path = root.join(path);
                if !out.contains(&path) {
                    out.push(path);
                }
            }
            out
        }
    })
}

/// `path` relative to `root` with `/` separators (or the full path when it
/// lies outside the root).
pub(crate) fn rel_path(root: &Path, path: &Path) -> String {
    let rel = path.strip_prefix(root).unwrap_or(path);
    let mut out = String::with_capacity(rel.as_os_str().len());
    for (i, c) in rel.components().enumerate() {
        if i > 0 && !out.ends_with('/') {
            out.push('/');
        }
        out.push_str(&c.as_os_str().to_string_lossy());
    }
    out
}

impl Ctx<'_> {
    fn accepts(&self, rel: &str, path: &Path) -> bool {
        self.mask.matches(rel)
            && self.pattern.is_none_or(|p| p.matches(rel))
            && self.filter.is_none_or(|keep| keep(rel, path))
    }

    fn search_file(&self, path: &Path, matcher: &RegexMatcher, searcher: &mut Searcher) {
        if self.skip_known_binary && crate::binary::is_known_binary_file(path) && (self.text.overlay)(path).is_none() {
            return;
        }
        let rel = rel_path(self.root, path);
        if !self.accepts(&rel, path) {
            return;
        }
        self.search_accepted_file(path, rel, matcher, searcher);
    }

    fn search_accepted_file(&self, path: &Path, rel: String, matcher: &RegexMatcher, searcher: &mut Searcher) {
        if self.max_file_bytes.is_some_and(|max| std::fs::metadata(path).is_ok_and(|meta| meta.len() > max)) {
            return;
        }
        let lone_crs = LoneCrs::default();
        // The search context needs the whole text to find comments and string literals. A file
        // whose text is past the longest the parser takes has none, so it is not read for them.
        let in_context = match self.literals {
            Some(literals) => 'context: {
                // The searcher counts its offsets from after the file's byte order mark.
                let mut mark = 0;
                let text = match (self.text.overlay)(path) {
                    Some(text) => text,
                    None => {
                        match std::fs::metadata(path) {
                            Ok(meta) if meta.len() > MAX_LITERALS_FILE_BYTES => {
                                if self.context.needs_literals() {
                                    return;
                                }
                                break 'context None;
                            }
                            Ok(_) => {}
                            Err(_) => return,
                        }
                        match std::fs::read(path) {
                            Ok(bytes) => match String::from_utf8(bytes) {
                                Ok(text) => {
                                    mark = text.len() - without_bom(&text).len();
                                    text
                                }
                                // Binary content has nothing to classify.
                                Err(e) => {
                                    match ide_vfs::decode_text(e.as_bytes(), (self.text.fallback)(path).as_deref()) {
                                        Some(text) => text,
                                        None => return,
                                    }
                                }
                            },
                            Err(_) => return,
                        }
                    }
                };
                let ranges = literals(path, &text[mark..]);
                if ranges.is_none() && self.context.needs_literals() {
                    return;
                }
                lone_crs.note(text.as_bytes());
                Some((text, ranges.unwrap_or_default()))
            }
            None => None,
        };
        let context = in_context.as_ref().map(|(text, ranges)| (self.context, ranges.as_slice(), without_bom(text)));
        let mut sink = FileSink::new(matcher, &self.ctl, context, &lone_crs);
        let result = match &in_context {
            Some((text, _)) => searcher.search_slice(matcher, text.as_bytes(), &mut sink),
            None => match (self.text.overlay)(path) {
                Some(text) => searcher.search_slice(matcher, text.as_bytes(), &mut sink),
                None => self.search_disk(path, matcher, searcher, &mut sink),
            },
        };
        if let Err(err) = result
            && !self.ctl.stopped()
        {
            tracing::debug!("search {}: {err}", path.display());
        }
        if sink.binary || sink.lines.is_empty() || self.ctl.cancelled.load(Relaxed) {
            self.ctl.release(sink.claimed);
            return;
        }
        sink.settle();
        if sink.lines.is_empty() {
            return;
        }
        self.ctl.files.fetch_add(1, Relaxed);
        (self.on_file)(FileMatches {
            path: path.into(),
            rel_path: rel,
            library: false,
            matches: sink.lines,
            doc: None,
        });
    }

    /// Streams the file's bytes; a file that turns out not to be UTF-8 (GBK,
    /// UTF-16 …) is searched again in its text decoded as the editor opens it,
    /// which is decoded as it is read.
    fn search_disk<'s>(
        &'s self,
        path: &Path,
        matcher: &'s RegexMatcher,
        searcher: &mut Searcher,
        sink: &mut FileSink<'s>,
    ) -> io::Result<()> {
        let lone_crs = sink.lone_crs;
        let file = StopReader { inner: std::fs::File::open(path)?, ctl: &self.ctl, hard: true };
        let mut reader = Utf8Probe::new(CountLoneCrs { inner: file, lone_crs });
        let result = searcher.search_reader(matcher, &mut reader, &mut *sink);
        // NUL bytes in the head of UTF-16 text stop the byte search; later ones mark binary.
        let decode = if sink.binary {
            reader.head.contains(&0) && !ide_vfs::looks_binary(&reader.head)
        } else {
            !reader.is_utf8()
        };
        // A stopped search needs the decoded text only to fill what the byte search claimed.
        if !decode || (self.ctl.stopped() && sink.claimed == 0) {
            return result;
        }
        // Only cancellation ends the reading: a search that hit the match limit still fills its claim.
        let open = || Ok(StopReader { inner: std::fs::File::open(path)?, ctl: &self.ctl, hard: false });
        let Some(text) = ide_vfs::decode_stream(open, (self.text.fallback)(path).as_deref())? else {
            sink.binary = true;
            return Ok(());
        };
        let mut text = text;
        // Text held whole gets the searcher's binary check only on its first 64 KiB and on the
        // lines that match; this keeps that for the text read piece by piece.
        let mut head = Vec::with_capacity(BINARY_HEAD_LEN);
        (&mut text).take(BINARY_HEAD_LEN as u64).read_to_end(&mut head)?;
        if head.contains(&0) {
            sink.binary = true;
            return Ok(());
        }
        let claimed = sink.claimed;
        lone_crs.reset();
        *sink = FileSink::new(matcher, &self.ctl, None, lone_crs);
        sink.claimed = claimed;
        sink.binary_in_matches = true;
        searcher.set_binary_detection(BinaryDetection::none());
        let text = CountLoneCrs { inner: io::Cursor::new(head).chain(text), lone_crs };
        let result = searcher.search_reader(matcher, text, sink);
        searcher.set_binary_detection(BinaryDetection::quit(0));
        result
    }
}

/// FNV-1a of `text` with the line ends a document has, going on from `before`.
pub(crate) fn checksum(before: Option<u32>, text: &[u8]) -> u32 {
    let crlf = |i: usize| text[i] == b'\r' && text.get(i + 1) == Some(&b'\n');
    let bytes = text.iter().enumerate().filter(|&(i, _)| !crlf(i)).map(|(_, &b)| if b == b'\r' { b'\n' } else { b });
    bytes.fold(before.unwrap_or(0x811c_9dc5), |hash, b| (hash ^ u32::from(b)).wrapping_mul(0x0100_0193))
}

/// Keeps the first `budget` match ranges.
fn truncate(lines: &mut Vec<LineMatch>, mut budget: usize) {
    lines.retain_mut(|line| {
        if line.ranges.len() > budget {
            line.ranges.truncate(budget);
            line.rest = None;
        }
        budget -= line.ranges.len();
        !line.ranges.is_empty()
    });
}

struct FileSink<'a> {
    matcher: &'a RegexMatcher,
    ctl: &'a Control<'a>,
    lines: Vec<LineMatch>,
    /// Match ranges kept so far.
    count: u32,
    /// Matches claimed from the shared budget: up to `count`, or more while a decoded
    /// file is searched again under the claim of its byte search.
    claimed: u32,
    binary: bool,
    /// A NUL byte in a matching line marks the file binary (the searcher's own check is off).
    binary_in_matches: bool,
    ticks: u32,
    /// Scratch buffers reused across lines.
    found: Vec<(usize, usize)>,
    ranges: Vec<(usize, usize)>,
    /// Search context filter, the file's comments / string literals and its text.
    context: Option<(SearchContext, &'a [LiteralRange], &'a str)>,
    lone_crs: &'a LoneCrs,
    /// An offset in the file and how many lone `\r`s are before it.
    counted: (u64, u64),
    /// Keeps the results of these lines only.
    wanted: Option<&'a HashSet<u32>>,
}

impl<'a> FileSink<'a> {
    fn new(
        matcher: &'a RegexMatcher,
        ctl: &'a Control<'a>,
        context: Option<(SearchContext, &'a [LiteralRange], &'a str)>,
        lone_crs: &'a LoneCrs,
    ) -> Self {
        Self {
            matcher,
            ctl,
            lines: Vec::new(),
            count: 0,
            claimed: 0,
            binary: false,
            binary_in_matches: false,
            ticks: 0,
            found: Vec::new(),
            ranges: Vec::new(),
            context,
            lone_crs,
            counted: (0, 0),
            wanted: None,
        }
    }

    /// How many lone `\r`s the file has before `m`: each ends a line in the editor.
    fn lone_crs_before(&mut self, m: &SinkMatch<'_>) -> u64 {
        if self.lone_crs.is_empty() {
            return 0;
        }
        let (buffer, from) = (m.buffer(), m.bytes_range_in_buffer().start);
        let start = m.absolute_byte_offset();
        let (at, count) = self.counted;
        let gap = usize::try_from(start - at).unwrap_or(usize::MAX);
        let before = match self.context {
            Some((.., text)) => count + count_lone_crs(&text.as_bytes()[at as usize..start as usize]),
            None if gap <= from => count + count_lone_crs(&buffer[from - gap..from]),
            None => self.lone_crs.up_to_end_of(buffer).saturating_sub(count_lone_crs(&buffer[from..])),
        };
        self.counted = (start, before);
        before
    }

    /// Claims the matches kept since the last claim. When the budget cannot take them
    /// all, keeps the ones it can, marks the limit hit and returns false.
    fn claim(&mut self) -> bool {
        if self.count <= self.claimed {
            return true;
        }
        let unclaimed = self.count - self.claimed;
        let granted = self.ctl.reserve(unclaimed);
        self.claimed += granted;
        if granted == unclaimed {
            return true;
        }
        self.ctl.limit_hit.store(true, Relaxed);
        self.ctl.stop.store(true, Relaxed);
        truncate(&mut self.lines, self.claimed as usize);
        self.count = self.claimed;
        false
    }

    /// Makes the claim match the matches kept once the file is done: claims the rest, or
    /// gives back the part of a byte search's claim the decoded text did not use.
    fn settle(&mut self) {
        if self.count < self.claimed {
            self.ctl.release(self.claimed - self.count);
            self.claimed = self.count;
        } else {
            self.claim();
        }
    }
}

impl Sink for FileSink<'_> {
    type Error = io::Error;

    fn matched(&mut self, _searcher: &Searcher, m: &SinkMatch<'_>) -> Result<bool, io::Error> {
        if self.binary_in_matches && memchr::memchr(0, m.bytes()).is_some() {
            self.binary = true;
            return Ok(false);
        }
        self.ticks += 1;
        let stop = self.ctl.stopped() || (self.ticks.is_multiple_of(CANCEL_CHECK_LINES) && self.ctl.should_stop());
        // Unless cancelled, a decoded file still fills the claim its byte search took.
        if stop && (self.count >= self.claimed || self.ctl.cancelled.load(Relaxed)) {
            return Ok(false);
        }
        let buffer = m.buffer();
        let range = m.bytes_range_in_buffer();
        let block = &buffer[range.clone()];
        let first_line = m.line_number().map_or(0, |n| n.saturating_sub(1));

        // Matches in the block, as offsets relative to the block. Searching the
        // whole buffer from the block start keeps look-behind context intact.
        let mut found = std::mem::take(&mut self.found);
        let mut ranges = std::mem::take(&mut self.ranges);
        found.clear();
        for_each_match(self.matcher, self.ctl.whole_word, &buffer[..range.end], range.start, |mm| {
            found.push((mm.start() - range.start, mm.end() - range.start));
        });
        if let Some((context, literals, _)) = self.context {
            let block_start = usize::try_from(m.absolute_byte_offset()).unwrap_or(usize::MAX);
            found.retain(|&(a, _)| context.keeps(literals, block_start.saturating_add(a)));
        }

        let mut next = found.iter().copied().peekable();
        let mut line_start = 0;
        let mut line_no = first_line + self.lone_crs_before(m);
        let split_at_crs = !self.lone_crs.is_empty();
        let mut keep_going = true;
        while keep_going && line_start < block.len() && next.peek().is_some() {
            let rest = &block[line_start..];
            let line_end = if split_at_crs { memchr::memchr2(b'\r', b'\n', rest) } else { memchr::memchr(b'\n', rest) };
            let line_end_incl = match line_end.map(|i| line_start + i) {
                Some(end) if block[end..].starts_with(b"\r\n") => end + 2,
                Some(end) => end + 1,
                None => block.len(),
            };
            let mut content_end = line_end_incl;
            if content_end > line_start && block[content_end - 1] == b'\n' {
                content_end -= 1;
            }
            if content_end > line_start && block[content_end - 1] == b'\r' {
                content_end -= 1;
            }
            ranges.clear();
            // Without the line end, which a match can take too.
            let text_end = line_end_incl - usize::from(matches!(block[line_end_incl - 1], b'\r' | b'\n'));
            let mut match_end = 0;
            while let Some(&(a, b)) = next.peek() {
                if a >= line_end_incl {
                    break;
                }
                next.next();
                match_end = b;
                let a = a.min(content_end);
                let b = b.clamp(a, content_end);
                ranges.push((a - line_start, b - line_start));
            }
            let line = u32::try_from(line_no).unwrap_or(u32::MAX);
            if !ranges.is_empty() && self.wanted.is_none_or(|lines| lines.contains(&line)) {
                self.count = self.count.saturating_add(u32::try_from(ranges.len()).unwrap_or(u32::MAX));
                line_matches(line, &block[line_start..content_end], &ranges, &mut self.lines);
                if match_end > text_end
                    && let Some(last) = self.lines.last_mut()
                {
                    last.rest = Some(checksum(last.rest, &block[text_end..match_end]));
                }
                // One match beyond the remaining budget is enough to know the limit is hit.
                let unclaimed = self.count.saturating_sub(self.claimed);
                if unclaimed >= CLAIM_BATCH || unclaimed > self.ctl.remaining() {
                    keep_going = self.claim();
                }
            }
            line_start = line_end_incl;
            line_no += 1;
        }
        self.found = found;
        self.ranges = ranges;
        Ok(keep_going)
    }

    fn binary_data(&mut self, _searcher: &Searcher, _offset: u64) -> Result<bool, io::Error> {
        self.binary = true;
        Ok(false)
    }
}

/// Aborts disk reads once the search is cancelled, or with `hard` once it is stopped.
struct StopReader<'a, R> {
    inner: R,
    ctl: &'a Control<'a>,
    hard: bool,
}

impl<R: Read> Read for StopReader<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let stop = if self.hard { self.ctl.should_stop() } else { self.ctl.cancel_requested() };
        if stop {
            return Err(io::Error::other("search stopped"));
        }
        self.inner.read(buf)
    }
}

/// How many leading bytes [`Utf8Probe`] keeps for the binary check.
const HEAD_LEN: usize = 8 * 1024;
/// [`Utf8Probe`] decodes only the blocks of this many bytes that are not ASCII.
const CHECK_LEN: usize = 1024;

/// `text` as the searcher counts its offsets.
fn without_bom(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

/// How many `\r`s of `bytes` are not followed by a `\n`.
fn count_lone_crs(bytes: &[u8]) -> u64 {
    let Some(first) = memchr::memchr(b'\r', bytes) else { return 0 };
    let bytes = &bytes[first..];
    let pairs = || bytes.iter().zip(&bytes[1..]).map(|(&a, &b)| (a == b'\r') & (b != b'\n'));
    // CRLF text has a `\r` on every line: without an early exit this vectorizes.
    let inside = if pairs().fold(false, |any, lone| any | lone) { pairs().filter(|&lone| lone).count() } else { 0 };
    inside as u64 + u64::from(bytes.last() == Some(&b'\r'))
}

/// Counts the lone `\r`s of a text read in pieces: the editor ends a line there, the
/// searcher doesn't. Its buffer ends after the last `\n` read, or with the text.
#[derive(Default)]
struct LoneCrs {
    up_to_lf: Cell<u64>,
    after_lf: Cell<u64>,
    /// Whether the last byte is a `\r`, counted until a `\n` follows.
    ends_in_cr: Cell<bool>,
}

impl LoneCrs {
    fn note(&self, bytes: &[u8]) {
        let Some(&last) = bytes.last() else { return };
        if self.ends_in_cr.replace(last == b'\r') && bytes[0] == b'\n' {
            self.after_lf.set(self.after_lf.get() - 1);
        }
        let new = count_lone_crs(bytes);
        let after = self.after_lf.get() + new;
        if after == 0 {
            return;
        }
        let tail = match memchr::memrchr(b'\n', bytes) {
            Some(lf) => count_lone_crs(&bytes[lf..]),
            None => after,
        };
        self.up_to_lf.set(self.up_to_lf.get() + after - tail);
        self.after_lf.set(tail);
    }

    fn is_empty(&self) -> bool {
        self.up_to_lf.get() + self.after_lf.get() == 0
    }

    fn up_to_end_of(&self, buffer: &[u8]) -> u64 {
        self.up_to_lf.get() + if buffer.ends_with(b"\n") { 0 } else { self.after_lf.get() }
    }

    fn reset(&self) {
        self.up_to_lf.set(0);
        self.after_lf.set(0);
        self.ends_in_cr.set(false);
    }
}

/// Passes bytes through while counting their lone `\r`s.
struct CountLoneCrs<'a, R> {
    inner: R,
    lone_crs: &'a LoneCrs,
}

impl<R: Read> Read for CountLoneCrs<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.lone_crs.note(&buf[..n]);
        Ok(n)
    }
}

/// Passes bytes through while checking that they are UTF-8, keeping the head
/// of the file.
struct Utf8Probe<R> {
    inner: R,
    head: Vec<u8>,
    /// Bytes of a character split across reads.
    partial: Vec<u8>,
    invalid: bool,
}

impl<R> Utf8Probe<R> {
    fn new(inner: R) -> Self {
        Self { inner, head: Vec::new(), partial: Vec::new(), invalid: false }
    }

    /// Whether everything read so far was UTF-8 (a truncated final character
    /// is not).
    fn is_utf8(&self) -> bool {
        !self.invalid && self.partial.is_empty()
    }

    fn check(&mut self, mut bytes: &[u8]) {
        if self.invalid || (self.partial.is_empty() && bytes.is_ascii()) {
            return;
        }
        if let Some(&lead) = self.partial.first() {
            let width = utf8_width(lead);
            let take = (width - self.partial.len()).min(bytes.len());
            self.partial.extend_from_slice(&bytes[..take]);
            bytes = &bytes[take..];
            if self.partial.len() < width {
                return;
            }
            if std::str::from_utf8(&self.partial).is_err() {
                self.invalid = true;
                return;
            }
            self.partial.clear();
        }
        match std::str::from_utf8(bytes) {
            Ok(_) => {}
            Err(e) if e.error_len().is_none() => self.partial.extend_from_slice(&bytes[e.valid_up_to()..]),
            Err(_) => self.invalid = true,
        }
    }
}

/// Encoded length of a UTF-8 sequence starting with `lead` (a valid lead byte
/// of an incomplete sequence).
fn utf8_width(lead: u8) -> usize {
    match lead {
        0xF0.. => 4,
        0xE0.. => 3,
        _ => 2,
    }
}

impl<R: Read> Read for Utf8Probe<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        let read = &buf[..n];
        if self.head.len() < HEAD_LEN {
            let take = (HEAD_LEN - self.head.len()).min(n);
            self.head.extend_from_slice(&read[..take]);
        }
        read.chunks(CHECK_LEN).for_each(|block| self.check(block));
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::Utf8Probe;
    use std::io::Read;

    /// Reads `bytes` through a probe in chunks of `chunk` bytes.
    fn probe(bytes: &[u8], chunk: usize) -> bool {
        let mut probe = Utf8Probe::new(bytes);
        let mut buf = vec![0; chunk];
        while probe.read(&mut buf).unwrap() > 0 {}
        probe.is_utf8()
    }

    /// A case-sensitive folder (WSL, a case-sensitive volume) can hold both `Foo.c` and `foo.c`.
    #[test]
    fn paths_differing_in_case_are_one_file_only_when_the_disk_says_so() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("Foo.c"), "").unwrap();
        let one_file = tmp.path().join("foo.c").exists();
        if !one_file {
            std::fs::write(tmp.path().join("foo.c"), "").unwrap();
        }
        let mut visited = super::VisitedSet::new(tmp.path());
        visited.insert_rel("Foo.c");
        assert!(visited.contains_rel("Foo.c"));
        assert_eq!(visited.contains_rel("foo.c"), one_file);
        assert!(!visited.contains_rel("bar.c"));
    }

    #[test]
    fn checks_utf8_across_read_boundaries() {
        let utf8 = "a中文😀b".as_bytes();
        let (gbk, _, _) = encoding_rs::GBK.encode("a中文b");
        for chunk in 1..=utf8.len() {
            assert!(probe(utf8, chunk), "chunk {chunk}");
            assert!(!probe(&gbk, chunk), "chunk {chunk}");
            assert!(!probe(&utf8[..utf8.len() - 2], chunk), "truncated, chunk {chunk}");
        }
        // Around the blocks that are checked one by one.
        for pad in super::CHECK_LEN - 8..super::CHECK_LEN + 2 {
            for tail in [utf8, &gbk, b"\xe4\xb8a", b"\xed\xa0\x80", b"\xf0\x9f\x98", b"\x80", b"\xc0\x80", b"ab"] {
                let bytes = [&vec![b'a'; pad], tail, &[b'a'; 2 * super::CHECK_LEN]].concat();
                assert_eq!(probe(&bytes, 64 * 1024), std::str::from_utf8(&bytes).is_ok(), "{tail:?} after {pad}");
            }
        }
    }
}

#[cfg(test)]
mod walk_tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn excluded_subtree_is_not_visited() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("edge/device/build/deep")).unwrap();
        std::fs::create_dir_all(root.join("edge/device/src")).unwrap();
        std::fs::write(root.join("edge/device/build/deep/generated.go"), "hit").unwrap();
        std::fs::write(root.join("edge/device/src/main.go"), "hit").unwrap();
        let mask = FileMask::new(&[], &["**/build/**".into()]).unwrap();
        let seen = Mutex::new(Vec::new());
        walk_files(&[root.to_path_buf()], true, true, &|path| mask.excludes_dir(&rel_path(root, path)), || {
            let seen = &seen;
            Box::new(move |path| {
                // No file-level mask here: a visit means the walker entered the subtree.
                seen.lock().unwrap().push(rel_path(root, path));
                WalkState::Continue
            })
        });
        assert_eq!(*seen.lock().unwrap(), ["edge/device/src/main.go"]);
        seen.lock().unwrap().clear();
        walk_files(
            &[root.join("edge/device/build/deep")],
            true,
            false,
            &|path| mask.excludes_dir(&rel_path(root, path)),
            || {
                let seen = &seen;
                Box::new(move |path| {
                    seen.lock().unwrap().push(rel_path(root, path));
                    WalkState::Continue
                })
            },
        );
        assert!(seen.lock().unwrap().is_empty());
    }
}

#[cfg(test)]
mod budget_tests {
    use super::*;

    fn control(cancel: &CancellationToken, max: u32) -> Control<'_> {
        Control {
            cancel,
            stop: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
            limit_hit: AtomicBool::new(false),
            matches: AtomicU32::new(0),
            files: AtomicU32::new(0),
            max,
            whole_word: false,
        }
    }

    /// Searches `lines` matching lines without finishing the file, like a walker thread mid-file.
    fn scan<'a>(ctl: &'a Control<'a>, matcher: &'a RegexMatcher, crs: &'a LoneCrs, lines: usize) -> FileSink<'a> {
        let mut sink = FileSink::new(matcher, ctl, None, crs);
        let mut searcher = SearcherBuilder::new().line_number(true).build();
        searcher.search_slice(matcher, "x\n".repeat(lines).as_bytes(), &mut sink).unwrap();
        sink
    }

    #[test]
    fn files_in_flight_never_hold_more_matches_than_the_budget() {
        let cancel = CancellationToken::new();
        let ctl = control(&cancel, 100);
        let matcher = RegexMatcher::new("x").unwrap();
        let crs = LoneCrs::default();
        let (first, second) = (scan(&ctl, &matcher, &crs, 150), scan(&ctl, &matcher, &crs, 150));
        assert_eq!((first.lines.len(), second.lines.len()), (100, 0));
        assert_eq!(ctl.matches.load(Relaxed), 100);
        assert!(ctl.limit_hit.load(Relaxed));
    }

    #[test]
    fn unclaimed_matches_of_a_file_in_flight_stay_within_the_budget() {
        let cancel = CancellationToken::new();
        let ctl = control(&cancel, 1000);
        let matcher = RegexMatcher::new("x").unwrap();
        let crs = LoneCrs::default();
        let mut first = scan(&ctl, &matcher, &crs, 40);
        let second = scan(&ctl, &matcher, &crs, 2000);
        assert_eq!((first.lines.len(), second.lines.len()), (40, 1000));
        assert!(!first.claim());
        assert_eq!((first.lines.len(), ctl.matches.load(Relaxed)), (0, 1000));
        assert!(ctl.limit_hit.load(Relaxed));
    }
}

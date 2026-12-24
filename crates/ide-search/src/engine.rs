//! Parallel walk + per-file search.

use crate::iter::for_each_match;
use crate::line::line_matches;
use crate::mask::FileMask;
use crate::pattern::ScopePattern;
use crate::query::{Compiled, line_terminator};
use crate::{
    FileMatches, LineMatch, LiteralRange, Literals, PathFilter, SearchContext, SearchScope, SearchSummary, TextSource,
};
use grep_regex::RegexMatcher;
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkMatch};
use ide_core::{CancellationToken, IdeError, IdeResult};
use ignore::{WalkBuilder, WalkState};
use std::cell::Cell;
use std::collections::HashSet;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering::Relaxed};
use std::time::Instant;

pub(crate) const DEFAULT_MAX_MATCHES: u32 = 10_000;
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
    text: TextSource<'a>,
    on_file: &'a (dyn Fn(FileMatches) + Sync),
    ctl: Control<'a>,
}

pub(crate) fn run(req: Request<'_>) -> IdeResult<SearchSummary> {
    let started = Instant::now();
    let roots = roots(req.root, req.scope)?;
    let ctx = Ctx {
        root: req.root,
        mask: &req.mask,
        pattern: req.pattern.as_ref(),
        filter: req.filter,
        context: req.context,
        literals: if req.context == SearchContext::Any { None } else { req.literals },
        max_file_bytes: req.max_file_bytes,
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
                    ctx.search_file(path, &matcher, &mut searcher);
                    if ctx.ctl.stopped() { WalkState::Quit } else { WalkState::Continue }
                })
            },
        );
    }

    let cancelled = ctx.ctl.cancelled.load(Relaxed) || req.cancel.is_cancelled();
    Ok(SearchSummary {
        files: ctx.ctl.files.load(Relaxed),
        matches: ctx.ctl.matches.load(Relaxed),
        limit_hit: ctx.ctl.limit_hit.load(Relaxed),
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
        .threads(std::thread::available_parallelism().map_or(4, |n| n.get()).min(12))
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
        SearchScope::Project | SearchScope::FileSet { .. } | SearchScope::Pattern { .. } => vec![dir(Path::new(""))?],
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
    fn search_file(&self, path: &Path, matcher: &RegexMatcher, searcher: &mut Searcher) {
        let rel = rel_path(self.root, path);
        if !self.mask.matches(&rel)
            || self.pattern.is_some_and(|p| !p.matches(&rel))
            || self.filter.is_some_and(|keep| !keep(&rel))
        {
            return;
        }
        if self.max_file_bytes.is_some_and(|max| std::fs::metadata(path).is_ok_and(|meta| meta.len() > max)) {
            return;
        }
        let lone_crs = LoneCrs::default();
        // The search context needs the whole text to find comments and string literals. A file
        // whose text is past the longest the parser takes has none, so it is not read for them.
        let in_context = match self.literals {
            Some(literals) => 'context: {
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
                                Ok(text) => text,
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
                let ranges = literals(path, &text);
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
        (self.on_file)(FileMatches { path: path.into(), rel_path: rel, matches: sink.lines });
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

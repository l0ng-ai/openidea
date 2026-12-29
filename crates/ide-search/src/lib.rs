//! Find / Replace in Files (⌘⇧F / ⌘⇧R).
//!
//! Built on ripgrep's engine crates: a parallel `ignore` walk (skipping the
//! folders `.gitignore` / `.ignore` exclude and `.git`, but like IDEA keeping
//! ignored files elsewhere and hidden files) feeding
//! `grep-searcher` with a `grep-regex` matcher. Binary files are skipped,
//! unsaved editor buffers (the overlay) take precedence over disk content,
//! and all columns are UTF-16.

mod binary;
mod engine;
mod files;
mod iter;
mod line;
mod mask;
mod pattern;
mod query;
mod replace;
mod template;
mod words;

pub use binary::is_known_binary_file;
pub use files::{ScopeFile, scope_files};
pub use mask::FileMask;
pub use pattern::ScopePattern;
pub use replace::{
    ReplaceEvent, ReplaceHost, ReplacePreview, ReplaceSummary, ReplaceTarget, apply_edits, preserve_case, preview,
    replace_files, replace_files_in_context, replacement_edits, still_found,
};
pub use words::{WordFiles, WordQuery, files_with_word};

use grep_matcher::{Captures, Matcher};
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};
use template::Template;

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SearchQuery {
    pub pattern: String,
    pub is_regex: bool,
    pub case_sensitive: bool,
    pub whole_word: bool,
    /// File masks, e.g. `*.kt`, `src/**/*.ts`; an entry may also be a
    /// comma-separated list where `!mask` excludes. Empty = all files.
    pub include: Vec<String>,
    pub exclude: Vec<String>,
    pub scope: SearchScope,
    /// Stop after this many matches overall (0 = 10 000).
    pub max_matches: u32,
    /// Where in the code a match may lie (IDEA's search context filter).
    #[serde(default)]
    #[specta(optional)]
    pub context: SearchContext,
    /// Also search what `.gitignore` / `.ignore` / `info/exclude` leave out (the caller then
    /// adds none of the project's exclusions either).
    #[serde(default)]
    #[specta(optional)]
    pub include_excluded: bool,
    /// Leave out files over [`MAX_CODE_INSIGHT_FILE_BYTES`], as IDEA's TODO and word indexes do:
    /// a background scan never reads a log or a database dump.
    #[serde(default)]
    #[specta(optional)]
    pub skip_large_files: bool,
}

/// IDEA's search context: matches anywhere, only in, or outside comments and
/// string literals. Files whose language has no syntax tree contain neither.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SearchContext {
    #[default]
    Any,
    InComments,
    InStringLiterals,
    ExceptComments,
    ExceptStringLiterals,
    ExceptCommentsAndStringLiterals,
}

/// What a [`LiteralRange`] is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LiteralKind {
    Comment,
    String,
}

/// Byte range of a comment or string literal in a file's text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LiteralRange {
    pub start: usize,
    pub end: usize,
    pub kind: LiteralKind,
}

impl SearchContext {
    /// Whether a match starting in `kind` (`None`: plain code) is kept.
    pub fn accepts(self, kind: Option<LiteralKind>) -> bool {
        match self {
            Self::Any => true,
            Self::InComments => kind == Some(LiteralKind::Comment),
            Self::InStringLiterals => kind == Some(LiteralKind::String),
            Self::ExceptComments => kind != Some(LiteralKind::Comment),
            Self::ExceptStringLiterals => kind != Some(LiteralKind::String),
            Self::ExceptCommentsAndStringLiterals => kind.is_none(),
        }
    }

    /// Whether a match starting at byte `at` is kept, given the file's sorted comments and
    /// string literals. Find and Replace both filter with it, so they keep the same matches.
    pub fn keeps(self, literals: &[LiteralRange], at: usize) -> bool {
        let i = literals.partition_point(|l| l.start <= at);
        self.accepts(literals[..i].last().filter(|l| at < l.end).map(|l| l.kind))
    }

    /// Only matches inside comments / string literals: files without any are skipped.
    pub(crate) fn needs_literals(self) -> bool {
        matches!(self, Self::InComments | Self::InStringLiterals)
    }
}

/// The largest file, in bytes, that a [`SearchQuery::skip_large_files`] search reads: IDEA's
/// code insight limit (`idea.max.intellisense.filesize`, 2500 KB).
pub const MAX_CODE_INSIGHT_FILE_BYTES: u64 = 2500 * 1024;

/// The most a search holds of one file's text read from disk: IDEA's content-load limit
/// (`idea.max.content.load.filesize`, 20 MB). A longer line, or in a multi-line search a longer
/// file, is not searched any further, so a file without line breaks is never read whole.
pub const MAX_SEARCH_BUFFER_BYTES: usize = 20 * 1024 * 1024;

/// The longest file text, in bytes, that is searched for comments and string literals: the
/// parser's limit (`ide_language::MAX_PARSE_BYTES`), above which a [`Literals`] finds none.
/// The search leaves a longer text unread by it.
pub const MAX_LITERALS_TEXT_BYTES: usize = 16 * 1024 * 1024;

/// Comments and string literals of a file's text (sorted, non-overlapping),
/// or `None` when its language has no syntax tree or the text is longer than
/// [`MAX_LITERALS_TEXT_BYTES`].
pub type Literals<'a> = &'a (dyn Fn(&Path, &str) -> Option<Vec<LiteralRange>> + Sync);

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SearchScope {
    Project,
    /// The project and the owning host's discovered library source / resource roots.
    /// The filesystem walker treats this as Project; the host adds a read-only library pass.
    ProjectAndLibraries,
    Directory {
        path: ide_core::IpcPath,
    },
    Files {
        paths: Vec<ide_core::IpcPath>,
    },
    /// IDEA's named scopes over the project's roots ("Project Production Files" …).
    /// Walks the project like `Project`; the caller passes the matching [`PathFilter`].
    FileSet {
        set: ProjectFileSet,
    },
    /// A custom scope: the project's files matching a [`ScopePattern`]
    /// (`file:src//*.ts&&!file:*test*`).
    Pattern {
        pattern: String,
    },
}

impl SearchScope {
    /// The file pattern of a [`SearchScope::Pattern`].
    pub fn pattern(&self) -> IdeResult<Option<ScopePattern>> {
        match self {
            Self::Pattern { pattern } => ScopePattern::parse(pattern).map(Some),
            _ => Ok(None),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ProjectFileSet {
    /// "Project Files": everything not excluded.
    All,
    /// "Project Production Files": not under a test root and not a test file.
    Production,
    /// "Project Test Files".
    Test,
}

/// Keeps a file (by `/`-separated project-relative path, for display, and its own path) in the search.
pub type PathFilter<'a> = &'a (dyn Fn(&str, &Path) -> bool + Sync);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LineMatch {
    /// 0-based line.
    pub line: u32,
    /// Line text, truncated around the matches for very long lines: such a line comes as one
    /// `LineMatch` per window, so the same `line` can repeat.
    pub text: String,
    /// UTF-16 column ranges within `text`.
    pub ranges: Vec<(u32, u32)>,
    /// Column offset of `text` in the real line (non-zero when truncated).
    pub text_offset: u32,
    /// When the last match goes on after `text`: a checksum of what it has there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub rest: Option<u32>,
}

/// All matches in one file; streamed to the UI as they are found.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FileMatches {
    pub path: ide_core::IpcPath,
    pub rel_path: String,
    /// The match is in a read-only dependency source/resource.
    #[serde(default)]
    #[specta(optional)]
    pub library: bool,
    pub matches: Vec<LineMatch>,
    /// The open document they were found in; `None` for the file on disk.
    #[serde(default)]
    #[specta(optional)]
    pub doc: Option<SearchedDoc>,
}

/// An open document at the version a search read it. An edit can happen before the results reach the client, which
/// tells from this whether they have it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SearchedDoc {
    pub id: ide_core::DocId,
    pub version: u32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SearchSummary {
    pub files: u32,
    pub matches: u32,
    pub limit_hit: bool,
    /// The separate library pass reached its file/byte budget (not a match limit).
    #[serde(default)]
    #[specta(optional)]
    pub library_limit_hit: bool,
    pub cancelled: bool,
    pub elapsed_ms: u32,
}

/// Text of unsaved open documents takes precedence over disk content.
pub type Overlay<'a> = &'a (dyn Fn(&Path) -> Option<String> + Sync);

/// The encoding to read a file with when it is not UTF-8 and the encoding detected for it is not
/// trusted to be right (GBK, UTF-16 …): its label, or `None` to go by what is detected.
pub type FallbackEncoding<'a> = &'a (dyn Fn(&Path) -> Option<String> + Sync);

/// Where a search reads file text from: the open document when `overlay` has
/// it, else the file on disk, decoded as the editor opens it when it is not UTF-8
/// (`fallback` picks the encoding that [`ide_vfs::decode_text`] takes).
#[derive(Clone, Copy)]
pub struct TextSource<'a> {
    pub overlay: Overlay<'a>,
    pub fallback: FallbackEncoding<'a>,
}

impl<'a> TextSource<'a> {
    /// Non-UTF-8 files decode as detected, without a configured fallback encoding.
    pub fn detected(overlay: Overlay<'a>) -> Self {
        Self { overlay, fallback: &|_| None }
    }
}

/// Searches `root` in parallel, calling `on_file` for each file with matches.
///
/// `on_file` is called from worker threads as files complete. Cancellation
/// and the match limit are reported in the summary rather than as errors.
pub fn search(
    root: &Path,
    query: &SearchQuery,
    overlay: Overlay<'_>,
    cancel: &CancellationToken,
    on_file: &(dyn Fn(FileMatches) + Sync),
) -> IdeResult<SearchSummary> {
    search_filtered(root, query, None, overlay, cancel, on_file)
}

/// [`search`], keeping only files `filter` accepts (e.g. a [`SearchScope::FileSet`]).
pub fn search_filtered(
    root: &Path,
    query: &SearchQuery,
    filter: Option<PathFilter<'_>>,
    overlay: Overlay<'_>,
    cancel: &CancellationToken,
    on_file: &(dyn Fn(FileMatches) + Sync),
) -> IdeResult<SearchSummary> {
    search_in_context(root, query, filter, None, TextSource::detected(overlay), cancel, on_file)
}

/// Optional multi-wave ordering hints for [`search_prioritized`].
///
/// Results from earlier waves stream to `on_file` first without dropping or duplicating any file
/// in the scope.
pub struct SearchPriority<'a> {
    /// Files to search first before walking the tree (e.g. currently open editor buffers).
    /// Each path is validated against the scope, symlinks, masks, ignore rules, and path filter.
    pub open_files: &'a [PathBuf],
    /// Pre-discovered high-priority files (e.g. source-code files from the project index),
    /// searched in parallel before the directory walk. Each path is validated against the scope,
    /// symlinks, masks, ignore rules, and path filter.
    pub indexed_priority_files: &'a [PathBuf],
    /// When `Some(is_priority)` and no positive `include` mask is set, files accepted by
    /// `is_priority` are searched immediately during the disk walk while other text files are
    /// deferred (up to a bounded memory budget) to a final parallel pass after the walk finishes.
    /// Set to `None` when [`Self::indexed_priority_files`] already covers the priority files or
    /// when walking excluded trees.
    pub defer_non_priority: Option<&'a (dyn Fn(&Path) -> bool + Sync)>,
    /// Content roots inside the searched one, which are searched on their own.
    pub nested_roots: &'a [PathBuf],
    /// The project's folder when the searched folder is a content root in it.
    pub project_root: Option<&'a Path>,
}

/// [`search_filtered`] honouring [`SearchQuery::context`] with the comments and
/// string literals `literals` finds; without it every match is plain code.
pub fn search_in_context(
    root: &Path,
    query: &SearchQuery,
    filter: Option<PathFilter<'_>>,
    literals: Option<Literals<'_>>,
    text: TextSource<'_>,
    cancel: &CancellationToken,
    on_file: &(dyn Fn(FileMatches) + Sync),
) -> IdeResult<SearchSummary> {
    search_prioritized(root, query, filter, literals, text, None, cancel, on_file)
}

/// [`search_in_context`] with optional multi-wave prioritization: open files and source code
/// stream before other text files (data, localization, serialized assets) while keeping full
/// search completeness and deduplication.
#[allow(clippy::too_many_arguments)]
pub fn search_prioritized(
    root: &Path,
    query: &SearchQuery,
    filter: Option<PathFilter<'_>>,
    literals: Option<Literals<'_>>,
    text: TextSource<'_>,
    priority: Option<SearchPriority<'_>>,
    cancel: &CancellationToken,
    on_file: &(dyn Fn(FileMatches) + Sync),
) -> IdeResult<SearchSummary> {
    let mask = FileMask::new(&query.include, &query.exclude)?;
    if query.pattern.is_empty() {
        return Ok(SearchSummary::default());
    }
    engine::run(engine::Request {
        root,
        scope: &query.scope,
        compiled: query::compile(query)?,
        mask,
        pattern: query.scope.pattern()?,
        filter,
        context: query.context,
        literals,
        max_matches: query.max_matches,
        ignore_rules: !query.include_excluded,
        max_file_bytes: query.skip_large_files.then_some(MAX_CODE_INSIGHT_FILE_BYTES),
        text,
        priority,
        cancel,
        on_file,
    })
}

/// A compiled matcher for bounded, already decoded library texts. It uses the same
/// match, context and UTF-16 line result machinery as the disk search.
pub struct TextMatcher {
    compiled: query::Compiled,
    mask: FileMask,
    context: SearchContext,
}

impl TextMatcher {
    pub fn new(query: &SearchQuery) -> IdeResult<Self> {
        Ok(Self {
            compiled: query::compile(query)?,
            mask: FileMask::new(&query.include, &query.exclude)?,
            context: query.context,
        })
    }

    /// Library entries are read-only text, even with an explicit binary file mask.
    pub fn accepts(&self, path: &Path, relative: &str) -> bool {
        !is_known_binary_file(path) && self.mask.matches(relative)
    }

    /// Return at most `remaining` matches from one already decoded file.
    pub fn find(
        &self,
        path: &Path,
        relative: String,
        text: &str,
        literals: Option<Literals<'_>>,
        remaining: u32,
        cancel: &CancellationToken,
    ) -> Option<FileMatches> {
        let matches =
            engine::bounded_text_matches(&self.compiled, self.context, path, text, literals, remaining, cancel);
        (!matches.is_empty()).then(|| FileMatches {
            path: path.into(),
            rel_path: relative,
            library: true,
            matches,
            doc: None,
        })
    }
}

/// Checks the pattern and file masks without searching, so the UI can flag an
/// invalid regex while the user types.
pub fn validate_query(query: &SearchQuery) -> IdeResult<()> {
    FileMask::new(&query.include, &query.exclude)?;
    query.scope.pattern()?;
    if !query.pattern.is_empty() {
        query::compile(query)?;
    }
    Ok(())
}

/// Checks the pattern and the groups `replacement` refers to without searching.
pub fn validate_replacement(query: &SearchQuery, replacement: &str) -> IdeResult<()> {
    if !query.pattern.is_empty() {
        Template::new(replacement, query.is_regex, &query::compile(query)?)?;
    }
    Ok(())
}

/// Byte ranges of the matches of `query` in `text`, matched as [`search`] does.
/// Unlike [`LineMatch`]es, a match spanning lines comes back whole.
pub fn match_ranges(text: &str, query: &SearchQuery) -> IdeResult<Vec<(usize, usize)>> {
    if query.pattern.is_empty() {
        return Ok(Vec::new());
    }
    let compiled = query::compile(query)?;
    let mut out = Vec::new();
    iter::for_each_match(&compiled.matcher, compiled.whole_word, text.as_bytes(), 0, |m| {
        out.push((m.start(), m.end()))
    });
    Ok(out)
}

/// Computes the replacement text for every match of `query` in `text`
/// (supports `$1` group references for regex queries).
///
/// Matching is identical to [`search`] (same case, whole-word and multi-line
/// rules). For regex queries the replacement supports `$1`, `${1}`, `$name`,
/// `${name}` and `$$`, plus IDEA's escapes `\n`, `\t`, `\r`, `\$` and `\\`
/// and its case changes `\u`, `\l`, `\U`, `\L` and `\E`.
/// `$1` takes further digits only while the pattern has that group, `$name` every
/// letter, digit and `_`; a group the pattern lacks is an invalid replacement.
/// Literal queries insert `replacement` verbatim.
pub fn replace_in_text(text: &str, query: &SearchQuery, replacement: &str) -> IdeResult<(String, u32)> {
    if query.pattern.is_empty() {
        return Ok((text.to_owned(), 0));
    }
    let compiled = query::compile(query)?;
    let matcher = &compiled.matcher;
    let haystack = text.as_bytes();
    let template = Template::new(replacement, query.is_regex, &compiled)?;
    let mut caps = matcher.new_captures().map_err(|e| IdeError::internal(e.to_string()))?;
    let mut out = Vec::with_capacity(text.len());
    let mut count = 0u32;
    let mut last = 0;
    iter::for_each_captures(matcher, compiled.whole_word, haystack, &mut caps, |caps| {
        let Some(m) = caps.get(0) else { return };
        out.extend_from_slice(&haystack[last..m.start()]);
        last = m.end();
        count += 1;
        template.expand(caps, haystack, &mut out);
    });
    out.extend_from_slice(&haystack[last..]);
    let out = String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    Ok((out, count))
}

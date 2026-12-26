// Ported from JetBrains intellij-community plugins/mcp-server (mcpserver.toolsets/src/general/SearchToolset.kt,
// SearchSymbolSupport.kt), Apache-2.0.
//! Text, regex, file and symbol search.
//!
//! Coordinates are 1-based, end exclusive; columns count UTF-16 code units like
//! the editor (one per character except emoji and other astral characters).

use crate::mcp::page::{OFFSET, Page};
use crate::mcp::tool::{Call, Output, Param, ParamType, Tool, shown};
use crate::mcp::util::{INDEXING_PARTIAL_RESULT_REASON, MEDIUM_TIMEOUT};
use crate::ops::fs::DirFilter;
use crate::ops::search::SearchEvent;
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use ide_core::{CancellationToken, IdeError, IdeResult, Location, Range};
use ide_search::{FileMask, FileMatches, SearchQuery, SearchScope, SearchSummary};
use ide_vfs::{Folder, WalkRules};
use parking_lot::Mutex;
use rayon::prelude::*;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const MAX_RESULTS_UPPER_BOUND: usize = 5000;
const DEFAULT_LIMIT: usize = 100;
pub const SYMBOL_SEARCH_DEFAULT_LIMIT: usize = 50;
pub const SEARCH_TIMEOUT_PARTIAL_RESULT_REASON: &str =
    "The search timed out after 10 s. Narrow the query or pass paths.";
/// Symbols requested from the index per result when `paths` filters them afterwards.
const SYMBOL_POOL_FACTOR: usize = 20;
const MAX_SYMBOL_POOL: usize = 20_000;
/// Matches Find in Files may report, per result asked for, when `paths` are filtered afterwards.
const UNMASKED_MATCH_FACTOR: usize = 20;
const MIN_UNMASKED_MATCHES: usize = 10_000;
/// UTF-16 units of a line Find in Files reports (`ide_search`'s line window); matches
/// outside the window of a longer line are left out.
const LINE_WINDOW: usize = 500;

const INCLUDE_EXCLUDED_DESCRIPTION: &str = "Whether to include excluded/ignored files in results";
const PATHS_DESCRIPTION: &str = "Optional list of project-relative glob patterns to filter results (absolute ones for a \
project attached outside it). Supports '!' excludes. Trailing '/' expands to '**'. Patterns without '/' are treated as \
'**/pattern'. Empty strings are ignored.";
const LIMIT_DESCRIPTION: &str = "Results to return at most (default 100)";
const SYMBOL_LIMIT_DESCRIPTION: &str = "Results to return at most (default 50)";
const CONTEXT_DESCRIPTION: &str = "Lines around each match to return besides the matched line (`lineText`): \"+N\" the \
N lines after it (`contextAfter`), \"-N\" the N lines before it (`contextBefore`), \"N\" (or the number N) N lines on \
each side. At most 50. Default: the matched line only.";
/// A matched line longer than this (UTF-16 units) is cut to the match and [`SNIPPET_AROUND`] units
/// on each side of it; a longer context line to its start.
const MAX_LINE_TEXT: usize = 300;
const SNIPPET_AROUND: usize = 100;
const MAX_CONTEXT_LINES: u32 = 50;

pub fn tools() -> Vec<Tool> {
    vec![search_text(), search_regex(), search_symbol(), search_file()]
}

fn search_text() -> Tool {
    Tool::new(
        "search_text",
        "Searches for a text substring within project files.
Use this tool for fast text search with match coordinates.
Results include match coordinates when available (1-based line/column, end exclusive).
Each result has the matched line (`lineText`; a long line cut to the match and 100 characters on each side, marked
with …), and with `context` the lines around it.

Paths are glob patterns relative to the project root.
Examples: [\"src/**\", \"!**/test/**\"], [\"**/*.kt\"], [\"foo/\"].",
        |call| async move { text_search(call, false).await },
    )
    .param(Param::required("q", ParamType::String, "Text to search for"))
    .param(paths_param())
    .param(Param::optional("includeExcluded", ParamType::Boolean, INCLUDE_EXCLUDED_DESCRIPTION))
    .param(Param::optional("limit", ParamType::Integer, LIMIT_DESCRIPTION))
    .param(Param::optional("offset", ParamType::Integer, OFFSET))
    .param(Param::optional("context", ParamType::String, CONTEXT_DESCRIPTION))
    .output(result_schema())
}

fn search_regex() -> Tool {
    Tool::new(
        "search_regex",
        "Searches for regex matches within project files.
Use this tool when you need regex search with match coordinates.
Results include match coordinates when available (1-based line/column, end exclusive).
Each result has the matched line (`lineText`; a long line cut to the match and 100 characters on each side, marked
with …), and with `context` the lines around it.
The pattern uses Rust regex syntax and is case-sensitive; prefix `(?i)` to ignore case.

Paths are glob patterns relative to the project root.
Examples: [\"src/**\", \"!**/test/**\"], [\"**/*.kt\"], [\"foo/\"].",
        |call| async move { text_search(call, true).await },
    )
    .param(Param::required("q", ParamType::String, "Regex pattern to search for"))
    .param(paths_param())
    .param(Param::optional("includeExcluded", ParamType::Boolean, INCLUDE_EXCLUDED_DESCRIPTION))
    .param(Param::optional("limit", ParamType::Integer, LIMIT_DESCRIPTION))
    .param(Param::optional("offset", ParamType::Integer, OFFSET))
    .param(Param::optional("context", ParamType::String, CONTEXT_DESCRIPTION))
    .output(result_schema())
}

fn search_symbol() -> Tool {
    Tool::new(
        "search_symbol",
        "Searches for symbols (classes, methods, fields).
Use this tool for semantic lookup by identifier fragments.
Results include match coordinates when available (1-based line/column, end exclusive).
Project results have their line (`lineText`), and with `context` the lines around it.

Paths are glob patterns relative to the project root.
By default this searches project symbols only.
If you don't find a suitable result, try again with include_external=true to search SDK and library symbols too.",
        |call| async move { symbol_search(call).await },
    )
    .param(Param::required("q", ParamType::String, "Symbol query text"))
    .param(paths_param())
    .param(Param::optional(
        "include_external",
        ParamType::Boolean,
        "Whether to include SDK and library symbols. Disabled by default; if nothing suitable is found, try again \
with include_external=true.",
    ))
    .param(Param::optional("limit", ParamType::Integer, SYMBOL_LIMIT_DESCRIPTION))
    .param(Param::optional("offset", ParamType::Integer, OFFSET))
    .param(Param::optional("context", ParamType::String, CONTEXT_DESCRIPTION))
    .output(result_schema())
}

fn search_file() -> Tool {
    Tool::new(
        "search_file",
        "Searches for files by glob pattern within the project.
Use this tool when you need to match file paths using glob syntax.

Glob patterns are relative to the project root.
Examples: \"**/*.kt\", \"src/**/Foo*.java\", \"build.gradle.kts\".
Patterns without '/' are treated as \"**/pattern\".
Paths are optional additional glob filters relative to the project root.",
        |call| async move { file_search(call).await },
    )
    .param(Param::required("q", ParamType::String, "Glob pattern to search for"))
    .param(paths_param())
    .param(Param::optional("includeExcluded", ParamType::Boolean, INCLUDE_EXCLUDED_DESCRIPTION))
    .param(Param::optional("limit", ParamType::Integer, LIMIT_DESCRIPTION))
    .param(Param::optional("offset", ParamType::Integer, OFFSET))
    .output(result_schema())
}

// --- results -------------------------------------------------------------------

/// One hit. Every search tool returns these, so they share one schema: `search_file`
/// fills only `filePath`, only `search_symbol` fills `name` and `container`.
#[derive(Serialize, Debug, Default, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
struct SearchItem {
    file_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    start_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    start_column: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    end_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    end_column: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    container: Option<String>,
    /// The text of `start_line` (cut when long).
    #[serde(skip_serializing_if = "Option::is_none")]
    line_text: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    context_before: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    context_after: Vec<String>,
}

impl SearchItem {
    fn at(file_path: String, r: Range) -> Self {
        Self {
            file_path,
            start_line: Some(r.start.line + 1),
            start_column: Some(r.start.col + 1),
            end_line: Some(r.end.line + 1),
            end_column: Some(r.end.col + 1),
            ..Default::default()
        }
    }
}

/// Empty fields are left out, so a search without hits is `{}`.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct SearchResult {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    items: Vec<SearchItem>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    more: bool,
    /// The `offset` of the next page, when `more`.
    #[serde(skip_serializing_if = "Option::is_none")]
    next_offset: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    partial_result_reason: Option<&'static str>,
}

fn result_schema() -> Value {
    let int = json!({ "type": "integer" });
    let string = json!({ "type": "string" });
    json!({
        "type": "object",
        "properties": {
            "items": { "type": "array", "items": {
                "type": "object",
                "properties": {
                    "filePath": string, "startLine": int, "startColumn": int, "endLine": int, "endColumn": int,
                    "name": string, "container": string, "lineText": string,
                    "contextBefore": { "type": "array", "items": string },
                    "contextAfter": { "type": "array", "items": string },
                },
                "required": ["filePath"],
            } },
            "more": { "type": "boolean" },
            "nextOffset": int,
            "partialResultReason": string,
        },
    })
}

/// The page of `call` and the results to find for it: up to its end.
fn page(call: &Call, default: usize) -> IdeResult<(Page, usize)> {
    let page = Page::of(call, default)?;
    Ok((page, page.end().min(MAX_RESULTS_UPPER_BOUND)))
}

/// Drops the results before the page, and the `nextOffset` when more follow. A search finds
/// [`MAX_RESULTS_UPPER_BOUND`] results at most, so no page starts past them.
fn skip<T>(page: Page, items: &mut Vec<T>, more: bool) -> Option<usize> {
    items.drain(..page.offset.min(items.len()));
    (more && page.end() < MAX_RESULTS_UPPER_BOUND).then_some(page.end())
}

fn query(call: &Call, empty: &str) -> IdeResult<String> {
    let q = call.str("q")?;
    if q.trim().is_empty() {
        return Err(IdeError::invalid(empty));
    }
    Ok(q)
}

// --- matched lines -------------------------------------------------------------

/// The `context` argument as (lines before, lines after).
fn context(call: &Call) -> IdeResult<(u32, u32)> {
    let invalid = || IdeError::invalid("context must be \"+N\", \"-N\" or N (lines after, before, or on each side)");
    let (sign, n) = match call.args.get("context") {
        None | Some(Value::Null) => return Ok((0, 0)),
        Some(Value::Number(n)) => (None, n.as_u64().ok_or_else(invalid)?),
        Some(Value::String(s)) => {
            let s = s.trim();
            match s.strip_prefix('+').map(|r| ('+', r)).or_else(|| s.strip_prefix('-').map(|r| ('-', r))) {
                Some((sign, rest)) => (Some(sign), rest.trim().parse().map_err(|_| invalid())?),
                None => (None, s.parse().map_err(|_| invalid())?),
            }
        }
        Some(_) => return Err(invalid()),
    };
    let n = (n.min(MAX_CONTEXT_LINES as u64)) as u32;
    Ok(match sign {
        Some('+') => (0, n),
        Some(_) => (n, 0),
        None => (n, n),
    })
}

/// `line`, or when longer than [`MAX_LINE_TEXT`] UTF-16 units, the part from [`SNIPPET_AROUND`]
/// units before 0-based UTF-16 column `start` to as many after `end`, with `…` where it was cut.
pub(super) fn snippet(line: &str, start: usize, end: usize) -> String {
    let units: usize = line.chars().map(char::len_utf16).sum();
    if units <= MAX_LINE_TEXT {
        return line.to_owned();
    }
    let from = start.saturating_sub(SNIPPET_AROUND);
    let to = end.max(start).saturating_add(SNIPPET_AROUND).min(units);
    let (mut out, mut at) = (String::new(), 0);
    for c in line.chars() {
        if at >= from && at < to {
            out.push(c);
        }
        at += c.len_utf16();
    }
    let before = if from > 0 { "\u{2026}" } else { "" };
    let after = if to < units { "\u{2026}" } else { "" };
    format!("{before}{out}{after}")
}

/// A context line: its first [`MAX_LINE_TEXT`] UTF-16 units.
fn context_line(line: &str) -> String {
    snippet(line, 0, MAX_LINE_TEXT.saturating_sub(SNIPPET_AROUND))
}

/// Fills `line_text` and the context of `items`, whose files are `absolute(item)` (none: left
/// as they are); each file is read once, with unsaved editor text.
async fn fill_lines(
    call: &Call,
    items: &mut [SearchItem],
    absolute: impl Fn(&SearchItem) -> Option<PathBuf>,
    (before, after): (u32, u32),
) {
    let host = call.host();
    let mut current: Option<(PathBuf, Option<Vec<String>>)> = None;
    for item in items {
        let (Some(path), Some(line)) = (absolute(item), item.start_line) else { continue };
        if current.as_ref().is_none_or(|(p, _)| p != &path) {
            let text = crate::ops::fs::fs_read_text(&host, call.window(), path.clone()).await.ok();
            let lines = text.map(|t| t.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l).to_owned()).collect());
            current = Some((path, lines));
        }
        let Some((_, Some(lines))) = &current else { continue };
        let index = line as usize - 1;
        let Some(text) = lines.get(index) else { continue };
        let start = item.start_column.unwrap_or(1) as usize - 1;
        let end = if item.end_line == Some(line) { item.end_column.map_or(start, |c| c as usize - 1) } else { start };
        item.line_text = Some(snippet(text, start, end));
        let first = index.saturating_sub(before as usize);
        item.context_before = lines[first..index].iter().map(|l| context_line(l)).collect();
        let last = (index + after as usize).min(lines.len() - 1);
        item.context_after = lines[index + 1..=last].iter().map(|l| context_line(l)).collect();
    }
}

// --- path globs ----------------------------------------------------------------

/// The `paths` argument every query tool takes.
pub(crate) fn paths_param() -> Param {
    Param::optional("paths", ParamType::StringList, PATHS_DESCRIPTION)
}

/// The `paths` argument: project-relative globs (absolute ones in a project attached outside
/// the project), `!` excludes. It only narrows: what the project leaves out stays out.
#[derive(Clone)]
pub(crate) struct PathScope {
    root: PathBuf,
    /// `None` when only excludes were given (everything is included).
    include: Option<GlobSet>,
    exclude: GlobSet,
    /// The globs as `FileMask` masks for Find in Files (`{a,b}` expanded, as masks
    /// split on commas), `None` when they cannot be expressed.
    masks: Option<(Vec<String>, Vec<String>)>,
    /// The folders the included globs lie in, `None` when one may match anywhere (`**/a.rs`).
    roots: Option<Vec<PathBuf>>,
    /// Set when only `root` is meant: a project attached to the window's, which reaches the window's
    /// other projects by these absolute globs only, or one in Restricted Mode, which reaches none.
    elsewhere: Option<GlobSet>,
}

impl PathScope {
    pub(crate) fn of(call: &Call) -> IdeResult<Self> {
        let (content, patterns) = (call.content_roots(), call.str_list("paths")?);
        if call.is_attached() {
            return Self::attached(
                call.root(),
                &content,
                &patterns,
                &crate::ops::search::shown_as(call.window_root(), call.root()),
            );
        }
        let mut scope = Self::new(call.root(), &content, &patterns)?;
        if !call.is_trusted() {
            scope.elsewhere = Some(GlobSet::empty());
        }
        Ok(scope)
    }

    /// The scope of a call for the project at `root` attached to the window's, which Find in
    /// Files shows as `prefix`.
    fn attached(root: &Path, content: &[PathBuf], patterns: &[String], prefix: &str) -> IdeResult<Self> {
        let mut scope = Self::new(root, content, patterns)?;
        let mut elsewhere = GlobSetBuilder::new();
        let mut folders = vec![root.to_path_buf()];
        for raw in patterns.iter().map(|p| p.trim()).filter(|p| !p.is_empty() && !p.starts_with('!')) {
            let glob = normalize_glob(raw, root, content)?;
            if is_absolute_pattern(&glob) {
                folders.extend(glob_folder(&glob, root));
                elsewhere.add(build_glob(&glob)?);
                // A folder is named with the files below it, as in `new`.
                elsewhere.add(build_glob(&format!("{}/**", glob.trim_end_matches('/')))?);
            }
        }
        scope.elsewhere = Some(elsewhere.build().map_err(|e| IdeError::invalid(format!("Invalid glob pattern: {e}")))?);
        // Masks go by the window's project. Those of a call that leaves the attached one, or whose
        // name reads as a glob, are applied afterwards.
        let plain = folders.len() == 1 && index_of_glob_char(prefix).is_none() && !prefix.contains([',', '!']);
        scope.masks = scope.masks.filter(|_| plain).map(|(include, exclude)| {
            let below = |masks: Vec<String>| masks.into_iter().map(|m| format!("{prefix}/{m}")).collect();
            (below(include), below(exclude))
        });
        // A glob that may match anywhere is meant below `root`.
        scope.roots.get_or_insert(folders);
        Ok(scope)
    }

    /// `attached`: the content roots, whose files outside `root` the globs name by absolute path.
    fn new(root: &Path, attached: &[PathBuf], patterns: &[String]) -> IdeResult<Self> {
        let (mut include, mut exclude) = (GlobSetBuilder::new(), GlobSetBuilder::new());
        let (mut include_masks, mut exclude_masks) = (Vec::new(), Vec::new());
        let mut roots = Vec::new();
        let mut has_include = false;
        let mut maskable = true;
        let mut anywhere = false;
        for raw in patterns {
            let raw = raw.trim();
            if raw.is_empty() {
                continue;
            }
            let (negated, pattern) = match raw.strip_prefix('!') {
                Some(rest) if rest.trim().is_empty() => return Err(IdeError::invalid("Exclude pattern is empty")),
                Some(rest) => (true, rest.trim()),
                None => (false, raw),
            };
            let mut glob = normalize_glob(pattern, root, attached)?;
            // A path naming an existing directory covers the files below it.
            if index_of_glob_char(&glob).is_none() && root.join(&glob).is_dir() {
                glob.push_str("/**");
            }
            if !negated {
                match glob_folder(&glob, root) {
                    Some(folder) => roots.push(folder),
                    None => anywhere = true,
                }
            }
            let alternatives = expand_braces(&engine_mask(&glob, attached));
            maskable &= alternatives.is_some();
            let (set, masks) =
                if negated { (&mut exclude, &mut exclude_masks) } else { (&mut include, &mut include_masks) };
            set.add(build_glob(&glob)?);
            masks.extend(alternatives.into_iter().flatten());
            has_include |= !negated;
        }
        let build = |b: GlobSetBuilder| b.build().map_err(|e| IdeError::invalid(format!("Invalid glob pattern: {e}")));
        // A folder inside another one is walked with it.
        roots.sort();
        roots.dedup_by(|inner, outer| inner.starts_with(outer));
        Ok(Self {
            root: root.to_path_buf(),
            include: if has_include { Some(build(include)?) } else { None },
            exclude: build(exclude)?,
            masks: maskable.then_some((include_masks, exclude_masks)),
            roots: (has_include && !anywhere).then_some(roots),
            elsewhere: None,
        })
    }

    /// Whether every path is in.
    pub(crate) fn is_all(&self) -> bool {
        self.is_unset() && self.elsewhere.is_none()
    }

    /// Whether the call named no `paths`: what a language server finds from a place in the project
    /// then stays whole, wherever it lies.
    pub(crate) fn is_unset(&self) -> bool {
        self.include.is_none() && self.exclude.is_empty()
    }

    /// What Find in Files searches for it.
    fn search_scope(&self) -> SearchScope {
        match &self.elsewhere {
            Some(elsewhere) if elsewhere.is_empty() => SearchScope::Directory { path: self.root.clone().into() },
            _ => SearchScope::Project,
        }
    }

    /// `path` is project-relative with `/` (absolute outside the project).
    pub(crate) fn matches(&self, path: &str) -> bool {
        self.elsewhere.as_ref().is_none_or(|s| !is_absolute_pattern(path) || s.is_match(path))
            && self.include.as_ref().is_none_or(|s| s.is_match(path))
            && !self.exclude.is_match(path)
    }

    pub(crate) fn matches_path(&self, path: &Path) -> bool {
        self.is_all() || self.matches(&shown(&self.root, path))
    }

    /// Whether `dir` or a file in it is in: a directory something runs in.
    pub(crate) fn matches_dir(&self, dir: &Path) -> bool {
        if self.is_all() {
            return true;
        }
        let dir = shown(&self.root, dir);
        self.matches(&dir) || self.matches(&if dir.is_empty() { "x".into() } else { format!("{dir}/x") })
    }

    /// The folders to walk instead of the whole project, `None` when a glob may match anywhere.
    pub(crate) fn roots(&self) -> Option<&[PathBuf]> {
        self.roots.as_deref()
    }
}

/// The folder a normalized glob lies in (the whole segments before its first glob character),
/// `None` for one that may match anywhere.
fn glob_folder(glob: &str, root: &Path) -> Option<PathBuf> {
    let end = index_of_glob_char(glob).map_or(glob.len(), |i| glob[..i].rfind('/').unwrap_or(0));
    let prefix = glob[..end].trim_end_matches('/');
    if prefix.is_empty() {
        return None;
    }
    let path = root.join(prefix);
    // A file named by its path lies in its folder.
    Some(if index_of_glob_char(glob).is_none() && !path.is_dir() { path.parent()?.to_path_buf() } else { path })
}

/// `glob` as Find in Files matches it: a project attached outside the project goes by its
/// folder name there (as `search_project` shows its files), not by its absolute path.
fn engine_mask(glob: &str, attached: &[PathBuf]) -> String {
    if is_absolute_pattern(glob) {
        for root in attached {
            let shown = root.to_string_lossy().replace('\\', "/");
            if let Some(rest) = glob.strip_prefix(&shown).filter(|r| r.is_empty() || r.starts_with('/')) {
                return format!("{}{rest}", root.file_name().unwrap_or_default().to_string_lossy());
            }
        }
    }
    glob.to_owned()
}

/// A glob as a project-relative pattern: `\` → `/`, leading `./` dropped, `dir/` → `dir/**`,
/// `name` → `**/name`, and its leading directories (`..`, absolute paths) resolved against
/// `root`; absolute in a project of `attached` outside it. Errors when that points outside the
/// project.
fn normalize_glob(raw: &str, root: &Path, attached: &[PathBuf]) -> IdeResult<String> {
    let mut value = raw.trim().replace('\\', "/");
    if value.is_empty() {
        return Err(IdeError::invalid("Glob pattern is empty"));
    }
    while let Some(rest) = value.strip_prefix("./") {
        value = rest.to_owned();
    }
    if value.ends_with('/') {
        let dir = value.trim_end_matches('/');
        value = if dir.is_empty() { "**".into() } else { format!("{dir}/**") };
    }
    if !value.contains('/') {
        value = format!("**/{value}");
    }
    let value = normalize_path_pattern(&value, root, attached)?;
    if value.is_empty() {
        return Err(IdeError::invalid(format!("Invalid glob pattern: {raw}")));
    }
    Ok(value)
}

/// Resolves the whole directory segments before the first glob character against `root`.
/// (JetBrains resolves up to the glob character itself, turning `src/Foo*.java` into
/// `src/Foo/*.java`; only whole segments are resolved here.)
fn normalize_path_pattern(pattern: &str, root: &Path, attached: &[PathBuf]) -> IdeResult<String> {
    let outside = || {
        IdeError::invalid(format!("Specified path '{pattern}' points to the location outside of the project directory"))
    };
    let prefix_len = match index_of_glob_char(pattern) {
        None => pattern.len(),
        Some(i) => pattern[..i].rfind('/').map_or(0, |slash| slash + 1),
    };
    let prefix = pattern[..prefix_len].trim_end_matches('/');
    if prefix.is_empty() {
        if is_absolute_pattern(pattern) {
            return Err(outside());
        }
        return Ok(pattern.to_owned());
    }
    let prefix_path = Path::new(prefix);
    let absolute = crate::mcp::tool::normalize(&if prefix_path.is_absolute() {
        prefix_path.to_path_buf()
    } else {
        root.join(prefix_path)
    });
    let suffix = pattern[prefix_len..].trim_start_matches('/');
    let Some(relative) = relative_to_root(root, &absolute) else {
        // A project attached outside the project goes by its absolute path, as its files do.
        let absolute = ide_core::canonicalize(&absolute).unwrap_or(absolute);
        if !attached.iter().any(|r| absolute.starts_with(r)) {
            return Err(outside());
        }
        let absolute = absolute.to_string_lossy().replace('\\', "/");
        return Ok(if suffix.is_empty() { absolute } else { format!("{absolute}/{suffix}") });
    };
    Ok(match (relative.is_empty(), suffix.is_empty()) {
        (true, _) => suffix.to_owned(),
        (false, true) => relative,
        (false, false) => format!("{relative}/{suffix}"),
    })
}

/// `path` relative to `root` with `/`, also when one of them is spelled through a symlink
/// (`/var` and `/private/var`); `None` outside `root`.
fn relative_to_root(root: &Path, path: &Path) -> Option<String> {
    let rel = match path.strip_prefix(root) {
        Ok(rel) => rel.to_path_buf(),
        Err(_) => {
            let canon_root = ide_core::canonicalize(root).ok()?;
            let existing = path.ancestors().find(|a| a.exists())?;
            let real = ide_core::canonicalize(existing).ok()?.join(path.strip_prefix(existing).ok()?);
            real.strip_prefix(&canon_root).ok()?.to_path_buf()
        }
    };
    Some(rel.to_string_lossy().replace('\\', "/"))
}

fn is_absolute_pattern(pattern: &str) -> bool {
    let b = pattern.as_bytes();
    pattern.starts_with('/') || (b.len() >= 3 && b[1] == b':' && b[2] == b'/')
}

fn index_of_glob_char(pattern: &str) -> Option<usize> {
    pattern.find(['*', '?', '[', ']', '{', '}'])
}

/// At most this many masks per glob from expanding its `{a,b}` groups.
const MAX_BRACE_ALTERNATIVES: usize = 64;

/// `glob` with its `{a,b}` groups expanded into separate globs without commas, for
/// `FileMask` (which splits on them). `None` for nested groups, braces or commas in a
/// character class, a comma outside a group, an unbalanced brace, or too many results.
fn expand_braces(glob: &str) -> Option<Vec<String>> {
    let mut out = vec![String::new()];
    let mut chars = glob.chars();
    let mut in_class = false;
    while let Some(c) = chars.next() {
        match c {
            '{' | '}' | ',' if in_class => return None,
            '[' => {
                in_class = true;
                out.iter_mut().for_each(|o| o.push(c));
            }
            ']' => {
                in_class = false;
                out.iter_mut().for_each(|o| o.push(c));
            }
            '{' => {
                let mut group = String::new();
                loop {
                    match chars.next()? {
                        '}' => break,
                        '{' | '[' | ']' => return None,
                        g => group.push(g),
                    }
                }
                let options: Vec<&str> = group.split(',').collect();
                if out.len() * options.len() > MAX_BRACE_ALTERNATIVES {
                    return None;
                }
                out = out.iter().flat_map(|o| options.iter().map(move |a| format!("{o}{a}"))).collect();
            }
            '}' | ',' => return None,
            _ => out.iter_mut().for_each(|o| o.push(c)),
        }
    }
    (!in_class).then_some(out)
}

/// `**/` matches zero or more directories; case follows the file system (insensitive on
/// macOS and Windows, like Find in Files' masks).
fn build_glob(glob: &str) -> IdeResult<globset::Glob> {
    GlobBuilder::new(glob)
        .literal_separator(true)
        .backslash_escape(false)
        .case_insensitive(cfg!(any(target_os = "macos", target_os = "windows")))
        .build()
        .map_err(|_| IdeError::invalid(format!("Invalid glob pattern: {glob}")))
}

// --- text / regex --------------------------------------------------------------

/// A match before it becomes a [`SearchItem`]; 1-based, end exclusive.
struct TextHit {
    file_path: String,
    line: u32,
    column: u32,
    end_line: u32,
    end_column: u32,
}

async fn text_search(call: Call, is_regex: bool) -> IdeResult<Output> {
    let pattern = query(&call, if is_regex { "Regex pattern is empty" } else { "Search text is empty" })?;
    let (page, limit) = page(&call, DEFAULT_LIMIT)?;
    let around = context(&call)?;
    let scope = PathScope::of(&call)?;
    // Globs Find in Files cannot take are applied afterwards, so the engine must not
    // stop at `limit` matches the filter may drop.
    let (masks, max_matches) = match scope.masks.clone() {
        // One more than asked tells whether there are more.
        Some(masks) => (masks, (limit + 1) as u32),
        // Bounded all the same (as the symbol pool): past it the result reports `more`.
        None => {
            let budget = ((limit + 1) * UNMASKED_MATCH_FACTOR).max(MIN_UNMASKED_MATCHES);
            (Default::default(), u32::try_from(budget).unwrap_or(u32::MAX))
        }
    };
    let (include, exclude) = masks;
    let query = SearchQuery {
        pattern: pattern.clone(),
        is_regex,
        case_sensitive: true,
        whole_word: false,
        include,
        exclude,
        scope: scope.search_scope(),
        max_matches,
        context: Default::default(),
        include_excluded: call.flag("includeExcluded", false)?,
        skip_large_files: false,
    };
    if is_regex && let Err(e) = ide_search::match_ranges("", &query) {
        return Err(IdeError::invalid(format!("Invalid regex pattern: {pattern} ({})", e.message)));
    }
    let (files, summary, timed_out) = run_search(&call, query.clone()).await?;
    // Content roots outside the project are reported by absolute path.
    let mut files: Vec<(String, FileMatches)> =
        files.into_iter().map(|f| (call.display(&f.path.0), f)).filter(|(path, _)| scope.matches(path)).collect();
    files.sort_by(|a, b| a.0.cmp(&b.0));
    // Only these can match a line break.
    let may_span = is_regex || pattern.contains('\n');
    let mut hits = Vec::new();
    let mut spanning = Vec::new();
    let host = call.host();
    for (path, file) in &files {
        if hits.len() > limit {
            break;
        }
        // Find in Files reports a very long line in windows cut around its matches: such lines
        // are matched again in the file's whole text, so a match keeps its real end.
        let long = |m: &ide_search::LineMatch| m.text_offset > 0 || m.text.encode_utf16().count() + 1 >= LINE_WINDOW;
        let whole = if file.matches.iter().any(long) {
            crate::ops::fs::fs_read_text(&host, call.window(), file.path.0.clone())
                .await
                .ok()
                .and_then(|text| Some((ide_search::match_ranges(&text, &query).ok()?, text)))
        } else {
            None
        };
        // One window per far-apart match: a line is expanded once.
        let mut expanded = std::collections::HashSet::new();
        // Line starts of the whole file, built once: a file with many matches would
        // otherwise rescan its whole text for every expanded line.
        let mut line_starts: Option<Vec<usize>> = None;
        for m in &file.matches {
            if let Some((ranges, text)) = &whole
                && long(m)
            {
                if expanded.insert(m.line) {
                    let starts = line_starts.get_or_insert_with(|| line_start_offsets(text));
                    hits.extend(line_hits(path, text, starts, ranges, m.line));
                }
                continue;
            }
            let line_end = m.text_offset + m.text.encode_utf16().count() as u32;
            for &(a, b) in &m.ranges {
                let (a, b) = (m.text_offset + a, m.text_offset + b);
                if may_span && b == line_end && hits.len() < limit {
                    spanning.push((hits.len(), file.path.0.clone()));
                }
                hits.push(TextHit {
                    file_path: path.clone(),
                    line: m.line + 1,
                    column: a + 1,
                    end_line: m.line + 1,
                    end_column: b + 1,
                });
            }
        }
    }
    let more = hits.len() > limit || summary.limit_hit || timed_out;
    hits.truncate(limit);
    extend_spanning(&call, &query, &mut hits, spanning).await;
    let mut items: Vec<SearchItem> = hits
        .into_iter()
        .map(|h| SearchItem {
            file_path: h.file_path,
            start_line: Some(h.line),
            start_column: Some(h.column),
            end_line: Some(h.end_line),
            end_column: Some(h.end_column),
            ..Default::default()
        })
        .collect();
    let next_offset = skip(page, &mut items, more);
    let absolute: std::collections::HashMap<&str, &Path> =
        files.iter().map(|(path, file)| (path.as_str(), file.path.0.as_path())).collect();
    fill_lines(&call, &mut items, |item| absolute.get(item.file_path.as_str()).map(|p| p.to_path_buf()), around).await;
    let partial_result_reason = timed_out.then_some(SEARCH_TIMEOUT_PARTIAL_RESULT_REASON);
    Output::json(SearchResult { items, more, next_offset, partial_result_reason })
}

/// Byte offset of the start of every line in `text`.
fn line_start_offsets(text: &str) -> Vec<usize> {
    std::iter::once(0).chain(text.match_indices('\n').map(|(i, _)| i + 1)).collect()
}

/// The matches of `ranges` (byte ranges in `text`) that start on 0-based `line`, with their
/// real end (on a later line for a match spanning lines).
fn line_hits(path: &str, text: &str, starts: &[usize], ranges: &[(usize, usize)], line: u32) -> Vec<TextHit> {
    let Some(&line_start) = starts.get(line as usize) else { return Vec::new() };
    let line_end = starts.get(line as usize + 1).map_or(text.len(), |s| s - 1);
    let column = |at: usize| -> (u32, u32) {
        let l = starts.partition_point(|&s| s <= at) - 1;
        (l as u32 + 1, text[starts[l]..at].encode_utf16().count() as u32 + 1)
    };
    let first = ranges.partition_point(|r| r.0 < line_start);
    ranges[first..]
        .iter()
        .take_while(|r| r.0 <= line_end)
        .map(|&(a, b)| {
            let (end_line, end_column) = column(b);
            TextHit { file_path: path.to_owned(), line: line + 1, column: column(a).1, end_line, end_column }
        })
        .collect()
}

/// A file's path, text, line start offsets and match byte ranges.
type FileText = (PathBuf, String, Vec<usize>, Vec<(usize, usize)>);

/// Find in Files reports only the first line of a match that spans lines: matches
/// ending at a line end get their real end from matching the file's text again.
async fn extend_spanning(call: &Call, query: &SearchQuery, hits: &mut [TextHit], spanning: Vec<(usize, PathBuf)>) {
    let host = call.host();
    let mut current: Option<FileText> = None;
    for (i, path) in spanning {
        if current.as_ref().is_none_or(|(p, ..)| p != &path) {
            let Ok(text) = crate::ops::fs::fs_read_text(&host, call.window(), path.clone()).await else { continue };
            let Ok(ranges) = ide_search::match_ranges(&text, query) else { continue };
            let starts = std::iter::once(0).chain(text.match_indices('\n').map(|(i, _)| i + 1)).collect();
            current = Some((path, text, starts, ranges));
        }
        let Some((_, text, starts, ranges)) = &current else { continue };
        let h = &mut hits[i];
        let Some(&line_start) = starts.get(h.line as usize - 1) else { continue };
        let Some(start) = byte_at(&text[line_start..], h.column - 1).map(|b| line_start + b) else { continue };
        let Ok(found) = ranges.binary_search_by_key(&start, |r| r.0) else { continue };
        let end = ranges[found].1;
        let end_line = starts.partition_point(|&s| s <= end) - 1;
        h.end_line = end_line as u32 + 1;
        h.end_column = text[starts[end_line]..end].encode_utf16().count() as u32 + 1;
    }
}

/// The byte offset of UTF-16 column `col` in `line`.
fn byte_at(line: &str, col: u32) -> Option<usize> {
    let mut units = 0;
    for (i, c) in line.char_indices() {
        if units == col {
            return Some(i);
        }
        units += c.len_utf16() as u32;
    }
    (units == col).then_some(line.len())
}

/// Runs Find in Files for at most [`MEDIUM_TIMEOUT`], cancelling it when the call is
/// cancelled. Returns what was found and whether the time ran out.
async fn run_search(call: &Call, query: SearchQuery) -> IdeResult<(Vec<FileMatches>, SearchSummary, bool)> {
    let host = call.host();
    let request = crate::mcp::tool::request_id();
    let files = Arc::new(Mutex::new(Vec::new()));
    let done = Arc::new(Mutex::new(None));
    let emit = {
        let (files, done) = (files.clone(), done.clone());
        crate::ops::Channel::new(move |event: SearchEvent| match event {
            SearchEvent::File { file } => files.lock().push(file),
            SearchEvent::Done { summary } => *done.lock() = Some(summary),
        })
    };
    let search = crate::ops::search::search_start(&host, call.window(), request, query, emit);
    tokio::pin!(search);
    let mut timed_out = false;
    tokio::select! {
        r = &mut search => r?,
        _ = call.cancel.cancelled() => {
            host.cancel_request(request);
            let _ = search.await;
            return Err(IdeError::cancelled());
        }
        _ = tokio::time::sleep(MEDIUM_TIMEOUT) => {
            host.cancel_request(request);
            let _ = search.await;
            timed_out = true;
        }
    }
    let summary = done.lock().take().unwrap_or_default();
    if summary.cancelled && !timed_out {
        return Err(IdeError::cancelled());
    }
    let files = std::mem::take(&mut *files.lock());
    Ok((files, summary, timed_out))
}

// --- files ---------------------------------------------------------------------

async fn file_search(call: Call) -> IdeResult<Output> {
    let q = query(&call, "Glob pattern is empty")?;
    let (page, limit) = page(&call, DEFAULT_LIMIT)?;
    let scope = PathScope::of(&call)?;
    let include_excluded = call.flag("includeExcluded", false)?;
    let root = call.root().to_path_buf();
    let project = call.project().clone();
    let content = call.content_roots();
    let normalized_q = normalize_glob(&q, &root, &content)?;
    let glob = GlobSetBuilder::new()
        .add(build_glob(&normalized_q)?)
        .build()
        .map_err(|_| IdeError::invalid(format!("Invalid glob pattern: {q}")))?;
    // Where a folder's exclusions are matched from: the content root holding it, or the project.
    let base_of =
        |dir: &Path| content.iter().filter(|r| dir.starts_with(r)).max_by_key(|r| r.components().count()).cloned();
    // The folders of `paths`, or the project folder and the content roots its walk does not
    // cover: those outside it and those inside it that it skips as ignored.
    let roots: Vec<(PathBuf, PathBuf)> = match scope.roots() {
        Some(dirs) => dirs
            .iter()
            .filter(|d| d.is_dir())
            .map(|d| (d.clone(), base_of(d).unwrap_or_else(|| root.clone())))
            .collect(),
        None => std::iter::once(root.clone())
            .chain(
                content
                    .iter()
                    .filter(|r| relative_to_root(&root, r).is_none() || ide_index::walk_skips(&root, r))
                    .cloned(),
            )
            .map(|r| (r.clone(), r))
            .collect(),
    };
    let query_folder = glob_folder(&normalized_q, &root);
    let host = call.host();
    let cancel = call.cancel.clone();
    let (paths, more, timed_out) = host
        .blocking(move || {
            // Precompile per-root `DirFilter` (same ignore/exclude rules as `ops::fs::fs_read_dir`)
            // and `FileMask` once per root instead of per directory.
            let mut dir_filters = Vec::new();
            let mut excludes = Vec::new();
            let mut rules = Vec::new();
            if !include_excluded {
                let mut filter_roots = vec![project.root.clone()];
                for r in project.attached_roots() {
                    if !filter_roots.contains(&r) {
                        filter_roots.push(r);
                    }
                }
                for (dir, _) in &roots {
                    if project.root_of(dir) == project.root
                        && !dir.starts_with(project.watcher.root())
                        && !filter_roots.contains(dir)
                    {
                        filter_roots.push(dir.clone());
                    }
                }
                dir_filters = filter_roots
                    .into_iter()
                    .map(|r| {
                        let filter = DirFilter::for_dir(&project, &r);
                        (r, filter)
                    })
                    .collect();
                let mut mask_bases = vec![root.clone()];
                for r in &content {
                    if !mask_bases.contains(r) {
                        mask_bases.push(r.clone());
                    }
                }
                for (_, base) in &roots {
                    if !mask_bases.contains(base) {
                        mask_bases.push(base.clone());
                    }
                }
                let container = ide_workspace::workspace::Workspace::load(&root)
                    .ok()
                    .flatten()
                    .is_some_and(|w| w.is_container(&root));
                for base in &mask_bases {
                    let project = ide_index::ignore_boundary(&root, !container, base);
                    let of_base = WalkRules::new(project, base, &[]);
                    rules.push((base.clone(), of_base.has_outer().then(|| Mutex::new(of_base))));
                }
                for base in mask_bases {
                    excludes.push((base.clone(), FileMask::new(&[], &project.search_excludes_in(&base))?));
                }
            }
            let walk = Walk {
                root,
                include_excluded,
                dir_filters,
                excludes,
                rules,
                walked_apart: roots.iter().map(|(dir, _)| dir.clone()).collect(),
                glob,
                scope,
                cancel,
                deadline: Instant::now() + MEDIUM_TIMEOUT,
            };
            let roots = match query_folder {
                Some(ref folder) => walk.narrow_roots(roots, folder, &content),
                None => roots.into_iter().map(|(dir, base)| (dir, base, true)).collect(),
            };
            let mut found = Vec::new();
            let mut stop = WalkStop::Done;
            for (dir, base, listed) in &roots {
                let remaining = limit.saturating_sub(found.len());
                let (part, part_stop) = walk.walk_dir(dir, base, *listed, remaining);
                found.extend(part);
                if part_stop != WalkStop::Done {
                    stop = part_stop;
                    break;
                }
            }
            if walk.cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            Ok((found, stop != WalkStop::Done, stop == WalkStop::TimedOut))
        })
        .await?;
    let mut items: Vec<SearchItem> =
        paths.into_iter().map(|file_path| SearchItem { file_path, ..Default::default() }).collect();
    let next_offset = skip(page, &mut items, more);
    let partial_result_reason = timed_out.then_some(SEARCH_TIMEOUT_PARTIAL_RESULT_REASON);
    Output::json(SearchResult { items, more, next_offset, partial_result_reason })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WalkStop {
    Done,
    Limit,
    TimedOut,
}

enum WalkEntry {
    Dir(PathBuf, bool),
    File(String),
}

struct Walk {
    root: PathBuf,
    include_excluded: bool,
    dir_filters: Vec<(PathBuf, DirFilter)>,
    excludes: Vec<(PathBuf, FileMask)>,
    /// By content root; `None` when no ignore file above the project matters there.
    rules: Vec<(PathBuf, Option<Mutex<WalkRules>>)>,
    /// The folders a walk starts from.
    walked_apart: Vec<PathBuf>,
    glob: GlobSet,
    scope: PathScope,
    cancel: CancellationToken,
    deadline: Instant,
}

impl Walk {
    fn filter_for(&self, dir: &Path) -> Option<&DirFilter> {
        if self.include_excluded {
            return None;
        }
        self.dir_filters
            .iter()
            .filter(|(r, _)| dir.starts_with(r))
            .max_by_key(|(r, _)| r.components().count())
            .map(|(_, f)| f)
    }

    /// Whether the walk lists the files of `dir`, which is no walk root, or only looks for
    /// repositories below it as Find in Files does; `None` when it leaves it out. `listed` is the
    /// answer for its parent.
    fn enters(&self, dir: &Path, listed: bool) -> Option<bool> {
        let Some(filter) = self.filter_for(dir) else { return Some(true) };
        if self.walked_apart.iter().any(|root| root == dir) {
            return None;
        }
        if listed && !filter.is_ignored_or_excluded(dir, true) {
            return Some(true);
        }
        if filter.is_excluded(dir) {
            return None;
        }
        let bases = self.rules.iter().filter(|(base, _)| dir != base && dir.starts_with(base));
        let (_, rules) = bases.max_by_key(|(base, _)| base.components().count())?;
        match rules.as_ref()?.lock().folder(dir) {
            Folder::Shown(_) => Some(true),
            Folder::Through => Some(false),
            Folder::Closed => None,
        }
    }

    fn mask_for(&self, base: &Path) -> Option<&FileMask> {
        self.excludes.iter().find(|(b, _)| b == base).map(|(_, m)| m)
    }

    /// Narrows initial walk roots using the literal directory prefix of `q`, verifying every
    /// skipped intermediate segment against `.git`, symlinks, `DirFilter`, and `FileMask` so
    /// narrowing produces the exact same result set as walking from each root.
    fn narrow_roots(
        &self,
        roots: Vec<(PathBuf, PathBuf)>,
        folder: &Path,
        content: &[PathBuf],
    ) -> Vec<(PathBuf, PathBuf, bool)> {
        let base_of =
            |dir: &Path| content.iter().filter(|r| dir.starts_with(r)).max_by_key(|r| r.components().count()).cloned();
        let mut out = Vec::new();
        for (dir, base) in roots {
            let candidate = if folder.starts_with(&dir) {
                let new_base = base_of(folder).unwrap_or_else(|| base.clone());
                self.resolve_narrowed_dir(&dir, folder, &new_base).map(|(d, listed)| (d, new_base, listed))
            } else if dir.starts_with(folder) {
                Some((dir, base, true))
            } else {
                None
            };
            if let Some(pair) = candidate
                && !out.contains(&pair)
            {
                out.push(pair);
            }
        }
        out
    }

    /// Validates that `folder` below `dir` is reachable without crossing symlinks, `.git`, or
    /// ignored/excluded ancestors, and resolves exact on-disk casing on case-insensitive volumes.
    /// With whether its files are listed ([`Self::enters`]).
    fn resolve_narrowed_dir(&self, dir: &Path, folder: &Path, base: &Path) -> Option<(PathBuf, bool)> {
        let rel = folder.strip_prefix(dir).ok()?;
        if rel.as_os_str().is_empty() {
            return dir.is_dir().then(|| (dir.to_path_buf(), true));
        }
        let mut probe = dir.to_path_buf();
        for comp in rel.components() {
            probe.push(comp);
            let meta = std::fs::symlink_metadata(&probe).ok()?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return None;
            }
        }
        // Preserve on-disk casing (macOS / Windows) while keeping `dir`'s prefix intact.
        let cased = match (dunce::canonicalize(dir), dunce::canonicalize(&probe)) {
            (Ok(cd), Ok(cf)) => cf.strip_prefix(&cd).map(|r| dir.join(r)).unwrap_or(probe),
            _ => probe,
        };
        let cased_rel = cased.strip_prefix(dir).ok()?;
        let mask = self.mask_for(base);
        let mut cur = dir.to_path_buf();
        let mut listed = true;
        for comp in cased_rel.components() {
            if comp.as_os_str() == ".git" {
                return None;
            }
            cur.push(comp);
            if !self.include_excluded {
                if cur != base {
                    listed = self.enters(&cur, listed)?;
                }
                if let Ok(in_base) = cur.strip_prefix(base)
                    && !in_base.as_os_str().is_empty()
                {
                    let in_base = in_base.to_string_lossy().replace('\\', "/");
                    if mask.is_some_and(|m| !m.matches(&in_base) || m.excludes_dir(&in_base)) {
                        return None;
                    }
                }
            }
        }
        Some((cased, listed))
    }

    /// Collects up to `limit` matching files under `dir` (inside walked root `base`) in exact
    /// depth-first entry-name order, parallelizing sibling directories with `rayon`. Unless `listed`,
    /// not the files directly in `dir`.
    fn walk_dir(&self, dir: &Path, base: &Path, listed: bool, limit: usize) -> (Vec<String>, WalkStop) {
        if self.cancel.is_cancelled() {
            return (Vec::new(), WalkStop::Done);
        }
        if Instant::now() >= self.deadline {
            return (Vec::new(), WalkStop::TimedOut);
        }
        let Ok(read) = std::fs::read_dir(dir) else {
            return (Vec::new(), WalkStop::Done);
        };
        let filter = self.filter_for(dir);
        let mask = self.mask_for(base);
        let mut seen: HashSet<OsString> = HashSet::new();
        let mut entries: Vec<(String, WalkEntry)> = Vec::new();
        let mut dir_count = 0usize;
        for entry in read {
            if self.cancel.is_cancelled() {
                return (Vec::new(), WalkStop::Done);
            }
            if Instant::now() >= self.deadline {
                return (Vec::new(), WalkStop::TimedOut);
            }
            let Ok(entry) = entry else { continue };
            let os_name = entry.file_name();
            if !seen.insert(os_name.clone()) {
                continue;
            }
            let Ok(ft) = entry.file_type() else { continue };
            // Symlinks (including symlinked directories, which may loop) are skipped, as in `fs_read_dir` walk.
            if ft.is_symlink() {
                continue;
            }
            let is_dir = ft.is_dir();
            let name = os_name.to_string_lossy().into_owned();
            if name == ".git" {
                continue;
            }
            let path = entry.path();
            if is_dir {
                let Some(listed) = self.enters(&path, listed) else { continue };
                let Ok(in_base) = path.strip_prefix(base) else { continue };
                if let Some(mask) = mask {
                    let in_base = in_base.to_string_lossy().replace('\\', "/");
                    if !mask.matches(&in_base) || mask.excludes_dir(&in_base) {
                        continue;
                    }
                }
                dir_count += 1;
                entries.push((name, WalkEntry::Dir(path, listed)));
            } else if listed {
                // Match the cheap in-memory globs before consulting `DirFilter` / `FileMask` so
                // non-matching files skip ignore-rule locking altogether.
                // Files of content roots outside the project go by absolute path, with `/` as elsewhere.
                let shown =
                    relative_to_root(&self.root, &path).unwrap_or_else(|| path.to_string_lossy().replace('\\', "/"));
                if !self.glob.is_match(&shown) || !self.scope.matches(&shown) {
                    continue;
                }
                if filter.is_some_and(|f| f.is_ignored_or_excluded(&path, false)) {
                    continue;
                }
                let Ok(in_base) = path.strip_prefix(base) else { continue };
                if let Some(mask) = mask {
                    let in_base = in_base.to_string_lossy().replace('\\', "/");
                    if !mask.matches(&in_base) {
                        continue;
                    }
                }
                entries.push((name, WalkEntry::File(shown)));
            }
        }
        entries.sort_by(|a, b| a.0.cmp(&b.0));

        if dir_count <= 1 {
            let mut found = Vec::new();
            for (_, entry) in entries {
                match entry {
                    WalkEntry::Dir(sub, listed) => {
                        let remaining = limit.saturating_sub(found.len());
                        let (part, stop) = self.walk_dir(&sub, base, listed, remaining);
                        found.extend(part);
                        if stop != WalkStop::Done {
                            return (found, stop);
                        }
                    }
                    WalkEntry::File(shown) => {
                        if found.len() == limit {
                            return (found, WalkStop::Limit);
                        }
                        found.push(shown);
                    }
                }
            }
            return (found, WalkStop::Done);
        }

        // Process sibling entries in parallel chunks so dense matches in large folders
        // (e.g. `node_modules` with `includeExcluded: true`) stop promptly while sparse
        // searches still saturate all cores, preserving exact depth-first entry order.
        const PARALLEL_CHUNK: usize = 32;
        let mut found = Vec::new();
        for chunk in entries.chunks(PARALLEL_CHUNK) {
            let remaining = limit.saturating_sub(found.len());
            let parts: Vec<(Vec<String>, WalkStop)> = chunk
                .par_iter()
                .map(|(_, entry)| match entry {
                    WalkEntry::Dir(sub, listed) => self.walk_dir(sub, base, *listed, remaining),
                    WalkEntry::File(shown) => (vec![shown.clone()], WalkStop::Done),
                })
                .collect();
            for (mut part, stop) in parts {
                let remaining = limit.saturating_sub(found.len());
                if part.len() > remaining {
                    found.extend(part.drain(..remaining));
                    return (found, WalkStop::Limit);
                }
                found.extend(part);
                if stop != WalkStop::Done {
                    return (found, stop);
                }
            }
        }
        (found, WalkStop::Done)
    }
}

// --- symbols -------------------------------------------------------------------

async fn symbol_search(call: Call) -> IdeResult<Output> {
    let started = Instant::now();
    let q = query(&call, "Search query is empty")?;
    let (page, limit) = page(&call, SYMBOL_SEARCH_DEFAULT_LIMIT)?;
    let around = context(&call)?;
    let scope = PathScope::of(&call)?;
    let external = call.flag("include_external", false)?;
    let host = call.host();
    let project = call.project().clone();
    let indexing_before = project.index.status().indexing;
    let pool = if scope.is_all() { limit + 1 } else { ((limit + 1) * SYMBOL_POOL_FACTOR).min(MAX_SYMBOL_POOL) };
    let found = {
        let (project, q, within) = (project.clone(), q.clone(), scope.clone());
        host.blocking(move || {
            Ok(if within.is_all() {
                project.index.find_symbols(&q, ide_index::SymbolFilter::All, pool)
            } else {
                // Filtered in the index: a pool cut before the filter could miss every match.
                project
                    .index
                    .find_symbols_until(&q, ide_index::SymbolFilter::All, pool, &|p| within.matches_path(p), &|| false)
                    .unwrap_or_default()
            })
        })
        .await?
    };
    let mut items: Vec<SearchItem> = found
        .into_iter()
        // By the path the other tools give: the index shows a root outside the project by its
        // folder name, which is no path to read.
        .map(|s| (call.display(&s.path.0), s))
        .filter(|(path, _)| scope.matches(path))
        .map(|(path, s)| SearchItem {
            name: Some(s.name),
            container: s.container.filter(|c| !c.is_empty()),
            ..SearchItem::at(path, s.range)
        })
        .collect();
    let mut timed_out = false;
    if external && items.len() <= limit {
        let budget = MEDIUM_TIMEOUT.saturating_sub(started.elapsed());
        let (symbols, out_of_time) = workspace_symbols(&call, &q, budget).await;
        timed_out = out_of_time;
        let mut roots = call.content_roots();
        if call.is_trusted() {
            roots.extend(crate::mcp::tool::attached_projects(call.window_root()));
        }
        for (name, container, location) in symbols {
            let path = location.uri.clone().unwrap_or_else(|| call.display(&location.path));
            // Project files (attached projects' too) obey `paths`; library symbols are what was
            // asked for.
            let inside = location.uri.is_none()
                && (!Path::new(&path).is_absolute() || roots.iter().any(|r| location.path.starts_with(r)));
            if inside && !scope.matches(&path) {
                continue;
            }
            let item = SearchItem {
                name: Some(name),
                container: container.filter(|c| !c.is_empty()),
                ..SearchItem::at(path, location.range)
            };
            if !items
                .iter()
                .any(|e| e.name == item.name && e.file_path == item.file_path && e.start_line == item.start_line)
            {
                items.push(item);
            }
            if items.len() > limit {
                break;
            }
        }
    }
    let more = items.len() > limit || timed_out;
    items.truncate(limit);
    let next_offset = skip(page, &mut items, more);
    // Project files (relative paths, or absolute ones of content roots); library URIs are left out.
    let root = call.root().to_path_buf();
    let absolute = |item: &SearchItem| {
        let path = Path::new(&item.file_path);
        (!item.file_path.contains("://")).then(|| if path.is_absolute() { path.to_path_buf() } else { root.join(path) })
    };
    fill_lines(&call, &mut items, absolute, around).await;
    let indexing = indexing_before || project.index.status().indexing;
    let partial_result_reason = if indexing {
        Some(INDEXING_PARTIAL_RESULT_REASON)
    } else {
        timed_out.then_some(SEARCH_TIMEOUT_PARTIAL_RESULT_REASON)
    };
    Output::json(SearchResult { items, more, next_offset, partial_result_reason })
}

/// The language servers' workspace symbols, and whether `budget` ran out first; empty
/// when none runs or they fail.
async fn workspace_symbols(call: &Call, q: &str, budget: Duration) -> (Vec<(String, Option<String>, Location)>, bool) {
    let host = call.host();
    let request = crate::mcp::tool::request_id();
    let symbols = crate::ops::lsp::lsp_workspace_symbols(&host, call.window(), request, q.to_owned());
    tokio::pin!(symbols);
    let result = tokio::select! {
        r = tokio::time::timeout(budget, &mut symbols) => r.ok(),
        _ = call.cancel.cancelled() => None,
    };
    match result {
        Some(Ok(symbols)) => (symbols.into_iter().map(|s| (s.name, s.container, s.location)).collect(), false),
        Some(Err(e)) => {
            tracing::debug!("MCP search_symbol: workspace symbols: {e}");
            (Vec::new(), false)
        }
        None => {
            host.cancel_request(request);
            let _ = symbols.await;
            (Vec::new(), !call.cancel.is_cancelled())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap().join("project");
        std::fs::create_dir_all(root.join("subdir1/nested")).unwrap();
        (dir, root)
    }

    fn scope(root: &Path, p: &[&str]) -> PathScope {
        PathScope::new(root, &[], &p.iter().map(|s| s.to_string()).collect::<Vec<_>>()).unwrap()
    }

    #[test]
    fn line_hits_take_precomputed_line_starts() {
        let text = "alpha\nbeta\ngamma\n";
        let starts = line_start_offsets(text);
        assert_eq!(starts, [0, 6, 11, 17]);
        let ranges = [(0, 5), (6, 10), (11, 16)];
        let hits = line_hits("f.txt", text, &starts, &ranges, 1);
        assert_eq!(hits.len(), 1);
        assert_eq!((hits[0].line, hits[0].column, hits[0].end_line, hits[0].end_column), (2, 1, 2, 5));
        assert!(line_hits("f.txt", text, &starts, &ranges, 9).is_empty());
    }

    #[test]
    fn normalizes_globs() {
        let (_dir, root) = root();
        let n = |p: &str| normalize_glob(p, &root, &[]);
        assert_eq!(n("*.rs").unwrap(), "**/*.rs");
        assert_eq!(n("./foo/bar.txt").unwrap(), "foo/bar.txt");
        assert_eq!(n("foo/").unwrap(), "foo/**");
        assert_eq!(n("/").unwrap(), "**/**");
        assert_eq!(n("./src/**/*.ts").unwrap(), "src/**/*.ts");
        assert_eq!(n("src\\gen\\*.rs").unwrap(), "src/gen/*.rs");
        assert_eq!(n("src/a/../Foo*.java").unwrap(), "src/Foo*.java");
        assert_eq!(n(&root.join("sub/Foo.kt").to_string_lossy()).unwrap(), "sub/Foo.kt");
        assert_eq!(n(&format!("{}/**/*.kt", root.display())).unwrap(), "**/*.kt");
        for outside in ["../outside/**", "/elsewhere/*.rs", "/**"] {
            let err = n(outside).unwrap_err().message;
            assert!(err.contains("outside of the project directory"), "{outside}: {err}");
        }
        assert!(n("  ").unwrap_err().message.contains("Glob pattern is empty"));
    }

    #[test]
    fn expands_brace_groups() {
        let e = |g: &str| expand_braces(g);
        assert_eq!(e("src/**/*.rs"), Some(vec!["src/**/*.rs".to_owned()]));
        assert_eq!(e("src/**/*.{ts,tsx}"), Some(vec!["src/**/*.ts".to_owned(), "src/**/*.tsx".to_owned()]));
        assert_eq!(e("{a,b}/*.{x,y}"), Some(["a/*.x", "a/*.y", "b/*.x", "b/*.y"].map(String::from).to_vec()));
        assert_eq!(e("a{,.bak}"), Some(vec!["a".to_owned(), "a.bak".to_owned()]));
        assert_eq!(e("[{]x"), None);
        assert_eq!(e("{a,{b,c}}"), None);
        assert_eq!(e("a,b"), None);
        assert_eq!(e("{a,b"), None);
        assert_eq!(e("a}"), None);
        assert_eq!(e(&"{a,b}".repeat(7)), None);
        assert_eq!(e(&"{a,b}".repeat(6)).map(|v| v.len()), Some(64));
    }

    #[test]
    fn utf16_columns_to_bytes() {
        assert_eq!(byte_at("a😀b", 0), Some(0));
        assert_eq!(byte_at("a😀b", 3), Some(5));
        assert_eq!(byte_at("a😀b", 4), Some(6));
        assert_eq!(byte_at("a😀b", 2), None);
        assert_eq!(byte_at("ab", 5), None);
    }

    #[test]
    fn long_lines_are_cut_around_the_match() {
        assert_eq!(snippet("short line", 0, 5), "short line");
        let line = format!("{}needle{}", "a".repeat(400), "b".repeat(400));
        let cut = snippet(&line, 400, 406);
        assert_eq!(cut, format!("\u{2026}{}needle{}\u{2026}", "a".repeat(100), "b".repeat(100)));
        let start = snippet(&line, 0, 0);
        assert!(start.starts_with('a') && start.ends_with('\u{2026}') && start.chars().count() == 101);
        assert_eq!(context_line(&"x".repeat(1000)).chars().count(), MAX_LINE_TEXT + 1);
    }

    #[test]
    fn path_scopes() {
        let (_dir, root) = root();
        let root = root.as_path();
        assert!(scope(root, &[]).is_all());
        assert!(scope(root, &["", " "]).is_all());
        let s = scope(root, &["subdir1/**", "!**/*.java"]);
        assert!(s.matches("subdir1/foo.txt"));
        assert!(!s.matches("subdir1/foo.java"));
        assert!(!s.matches("subdir2/foo.txt"));
        let s = scope(root, &["subdir1/**", "!subdir1/excluded/**"]);
        assert!(s.matches("subdir1/foo.txt") && !s.matches("subdir1/excluded/foo.txt"));
        // An existing directory covers the files below it; other names match files only.
        let s = scope(root, &["subdir1/nested"]);
        assert!(s.matches("subdir1/nested/foo.txt") && !s.matches("subdir1/other/foo.txt"));
        let s = scope(root, &["!gen"]);
        assert!(s.matches("src/gen/a.rs") && !s.matches("src/gen"));
        let s = scope(root, &["*.rs"]);
        assert!(s.matches("a.rs") && s.matches("x/y/a.rs") && !s.matches("a.ts"));
        assert!(s.matches("/abs/content/root/a.rs"));
        let s = scope(root, &["!*.md"]);
        assert!(s.matches("a.rs") && !s.matches("docs/a.md"));
        assert!(scope(root, &["*.{rs,ts}"]).masks.is_some());
        assert!(scope(root, &["*.{rs,{ts,js}}"]).masks.is_none());
        let err = |p: &str| PathScope::new(root, &[], &[p.to_owned()]).err().unwrap().message;
        assert!(err("a[").contains("Invalid glob pattern"));
        assert!(err("!").contains("Exclude pattern is empty"));
        assert!(err("../x/**").contains("outside of the project directory"));
    }

    #[test]
    fn paths_name_the_folders_to_walk_and_projects_attached_outside() {
        let (dir, root) = root();
        let roots = |p: &[&str]| scope(&root, p).roots().map(<[PathBuf]>::to_vec);
        // Only the folders the globs lie in, a folder inside another one walked with it.
        assert_eq!(roots(&["subdir1/**", "subdir1/nested/*.rs", "!**/gen/**"]), Some(vec![root.join("subdir1")]));
        assert_eq!(roots(&["subdir1/nested/x.rs"]), Some(vec![root.join("subdir1/nested")]));
        // A glob matching anywhere, or none included, means the whole project.
        assert_eq!(roots(&["subdir1/**", "**/*.rs"]), None);
        assert_eq!(roots(&["!**/*.md"]), None);

        let attached = ide_core::canonicalize(dir.path()).unwrap().join("attached");
        std::fs::create_dir_all(attached.join("src")).unwrap();
        let shown = attached.to_string_lossy().replace('\\', "/");
        let s = PathScope::new(&root, std::slice::from_ref(&attached), &[format!("{shown}/src/**")]).unwrap();
        assert!(s.matches(&format!("{shown}/src/a.rs")) && !s.matches("src/a.rs"));
        assert!(s.matches_path(&attached.join("src/a.rs")));
        assert_eq!(s.roots(), Some(&[attached.join("src")][..]));
        // Find in Files shows such a project's files under its folder name.
        assert_eq!(s.masks.unwrap().0, ["attached/src/**"]);
        let unattached = PathScope::new(&root, &[], &[format!("{shown}/src/**")]);
        assert!(unattached.err().unwrap().message.contains("outside of the project directory"));
    }
}

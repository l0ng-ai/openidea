//! Replace in Files (⇧⌘R): per-match edits, IDEA's "Preserve case", and the
//! cancellable multi-file run that applies them through a [`ReplaceHost`]
//! (the document layer in the app, so open editors update and each file is one
//! undoable step).

use crate::template::Template;
use crate::{LineMatch, LiteralRange, Literals, SearchContext, SearchQuery, engine, iter, query};
use grep_matcher::{Captures, Matcher};
use ide_core::{CancellationToken, IdeError, IdeResult, Pos, Range, TextEdit};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashSet;
use std::path::Path;
use std::time::Instant;

/// One file to replace in.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceTarget {
    pub path: ide_core::IpcPath,
    /// Start positions (0-based line, UTF-16 column) of the matches to replace,
    /// as reported by the search; `None` replaces every match in the file.
    /// Positions where no match starts any more are skipped.
    #[specta(optional)]
    pub only: Option<Vec<Pos>>,
    /// Start positions of matches to leave as they are (excluded or already
    /// replaced usages) when every other match in the file is replaced.
    #[serde(default)]
    #[specta(optional)]
    pub skip: Option<Vec<Pos>>,
    /// The search results that `only` comes from. A match whose result the search would no longer
    /// report there (the file changed since) is left alone and counted in
    /// [`ReplaceSummary::skipped`]. Lines without a result here go by the positions alone.
    #[serde(default)]
    #[specta(optional)]
    pub found: Option<Vec<LineMatch>>,
}

/// File events carry the edits in their original coordinates and document order, including
/// edits still in an open buffer after a save failure.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ReplaceEvent {
    /// A file was changed (`replacements` > 0) or had nothing left to replace.
    File {
        path: ide_core::IpcPath,
        replacements: u32,
        edits: Vec<TextEdit>,
        done: u32,
        total: u32,
    },
    Failed {
        path: ide_core::IpcPath,
        message: String,
        edits: Vec<TextEdit>,
        done: u32,
        total: u32,
    },
    Done {
        summary: ReplaceSummary,
    },
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceSummary {
    /// Files actually changed.
    pub files: u32,
    pub replacements: u32,
    pub failed: u32,
    /// Files changed in the editor but not saved because the file changed on disk first;
    /// counted in `files` too.
    pub unsaved: u32,
    /// Matches left alone because the file changed after the search found them.
    #[serde(default)]
    #[specta(optional)]
    pub skipped: u32,
    pub cancelled: bool,
    pub elapsed_ms: u32,
}

/// Before / after text of one file for the Replace preview.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReplacePreview {
    pub before: String,
    pub after: String,
    pub edits: Vec<TextEdit>,
}

/// Where replacements are applied. `compute` receives the file's current text
/// (unsaved editor buffer included) and returns the edits for it; the host
/// applies them atomically and fills `applied` with the edits retained on disk or in
/// the buffer. Returns whether saving was skipped because the file changed on disk.
pub trait ReplaceHost: Sync {
    fn edit_file(
        &self,
        path: &Path,
        compute: &mut dyn FnMut(&str) -> IdeResult<Vec<TextEdit>>,
        applied: &mut Vec<TextEdit>,
    ) -> IdeResult<bool>;
}

/// IDEA's "Preserve case": `FOO` → upper-cases the replacement, `Foo` →
/// capitalises it, `foo` → lower-cases its first letter. A replacement in capitals
/// (`URL`) becomes `Url` and `url` for the last two.
pub fn preserve_case(found: &str, replacement: &str) -> String {
    let letters_of = |text: &str| text.chars().filter(|c| c.to_lowercase().ne(c.to_uppercase())).collect::<Vec<char>>();
    let is_upper = |c: &char| c.is_uppercase();
    let letters = letters_of(found);
    let Some((first, tail)) = letters.split_first() else { return replacement.to_owned() };
    if !tail.is_empty() && letters.iter().all(is_upper) {
        return replacement.to_uppercase();
    }
    let cased = letters_of(replacement);
    let lower_found = !tail.iter().any(is_upper) && !letters.last().is_some_and(is_upper);
    if lower_found && cased.len() > 1 && cased.iter().all(is_upper) {
        let lower = replacement.to_lowercase();
        if !is_upper(first) {
            return lower;
        }
        return lower.replacen(&cased[0].to_lowercase().to_string(), &cased[0].to_string(), 1);
    }
    let mut chars = replacement.chars();
    let Some(head) = chars.next() else { return String::new() };
    let rest = chars.as_str();
    if is_upper(first) {
        head.to_uppercase().chain(rest.chars()).collect()
    } else {
        head.to_lowercase().chain(rest.chars()).collect()
    }
}

/// Byte offset → 0-based line / UTF-16 column.
struct Lines<'a> {
    text: &'a str,
    starts: Vec<usize>,
}

impl<'a> Lines<'a> {
    fn new(text: &'a str) -> Self {
        let mut starts = vec![0];
        starts.extend(memchr::memchr_iter(b'\n', text.as_bytes()).map(|i| i + 1));
        Self { text, starts }
    }

    fn pos(&self, byte: usize) -> Pos {
        let line = self.starts.partition_point(|&s| s <= byte) - 1;
        let start = self.starts[line];
        let col = self.text[start..byte].encode_utf16().count();
        Pos::new(line as u32, col as u32)
    }
}

/// The positions of `only` where a search of `text` still reports what it did in `found`: the
/// same text on the same line. Also how many are left out; those are not looked for elsewhere.
///
/// The search reads some closed files unlike their document (a `\r` that a regex matches, an encoding chosen for
/// the file that its bytes are not in): `closed` is what it reports there reading the file that
/// way, asked for only when results are missing from `text`.
pub fn still_found(
    text: &str,
    query: &SearchQuery,
    literals: Option<&[LiteralRange]>,
    only: &[Pos],
    found: &[LineMatch],
    closed: &dyn Fn() -> Vec<LineMatch>,
) -> IdeResult<(Vec<Pos>, u32)> {
    let lines: HashSet<u32> = found.iter().map(|m| m.line).collect();
    // Each match with what shows it: the text of its line, and what it has on further lines.
    fn shown(m: &LineMatch) -> impl Iterator<Item = (Pos, &str, Option<u32>)> {
        let last = m.ranges.len().saturating_sub(1);
        m.ranges
            .iter()
            .enumerate()
            .map(move |(i, r)| (Pos::new(m.line, m.text_offset + r.0), m.text.as_str(), m.rest.filter(|_| i == last)))
    }
    let found: HashSet<_> = found.iter().flat_map(shown).collect();
    let (compared, mut kept): (Vec<Pos>, Vec<Pos>) = only.iter().partition(|p| lines.contains(&p.line));
    let mut missing: HashSet<Pos> = compared.into_iter().collect();
    let mut keep = |now: Vec<LineMatch>| {
        kept.extend(now.iter().flat_map(shown).filter(|m| found.contains(m)).filter_map(|m| missing.take(&m.0)));
        !missing.is_empty()
    };
    let context = literals.map(|l| (query.context, l));
    if keep(engine::text_matches(&query::compile(query)?, text, &lines, context)) {
        keep(closed());
    }
    Ok((kept, missing.len() as u32))
}

/// The edits Replace makes in `text`, in document order. With `only`, just the
/// matches starting at those positions. Regex replacements are templates
/// (see [`crate::replace_in_text`]).
pub fn replacement_edits(
    text: &str,
    query: &SearchQuery,
    replacement: &str,
    preserve: bool,
    only: Option<&[Pos]>,
) -> IdeResult<Vec<TextEdit>> {
    edits_except(text, query, replacement, preserve, only, None, None)
}

/// [`replacement_edits`] leaving out the matches that start at `skip` and, given the text's
/// comments and string literals, those outside the query's [`crate::SearchContext`].
fn edits_except(
    text: &str,
    query: &SearchQuery,
    replacement: &str,
    preserve: bool,
    only: Option<&[Pos]>,
    skip: Option<&[Pos]>,
    literals: Option<&[LiteralRange]>,
) -> IdeResult<Vec<TextEdit>> {
    if query.pattern.is_empty() {
        return Ok(Vec::new());
    }
    let compiled = query::compile(query)?;
    let matcher = &compiled.matcher;
    let haystack = text.as_bytes();
    let template = Template::new(replacement, query.is_regex, &compiled)?;
    let only: Option<HashSet<Pos>> = only.map(|o| o.iter().copied().collect());
    let skip: HashSet<Pos> = skip.unwrap_or_default().iter().copied().collect();
    let lines = Lines::new(text);
    let mut caps = matcher.new_captures().map_err(|e| IdeError::internal(e.to_string()))?;
    let mut edits = Vec::new();
    let mut buf = Vec::new();
    iter::for_each_captures(matcher, compiled.whole_word, haystack, &mut caps, |caps| {
        let Some(m) = caps.get(0) else { return };
        let start = lines.pos(m.start());
        if only.as_ref().is_some_and(|o| !o.contains(&start))
            || skip.contains(&start)
            || literals.is_some_and(|l| !query.context.keeps(l, m.start()))
        {
            return;
        }
        buf.clear();
        template.expand(caps, haystack, &mut buf);
        let mut new_text = String::from_utf8_lossy(&buf).into_owned();
        if preserve && !template.changes_case() {
            new_text = preserve_case(&text[m.start()..m.end()], &new_text);
        }
        edits.push(TextEdit { range: Range::new(start, lines.pos(m.end())), new_text });
    });
    Ok(edits)
}

/// Applies non-overlapping, ordered `edits` (from [`replacement_edits`]) to `text`.
pub fn apply_edits(text: &str, edits: &[TextEdit]) -> String {
    let lines = Lines::new(text);
    let offset = |p: Pos| -> usize {
        let Some(&start) = lines.starts.get(p.line as usize) else { return text.len() };
        let mut units = 0u32;
        for (i, c) in text[start..].char_indices() {
            if units >= p.col || c == '\n' {
                return start + i;
            }
            units += c.len_utf16() as u32;
        }
        text.len()
    };
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for e in edits {
        let (from, to) = (offset(e.range.start), offset(e.range.end));
        if from < last {
            continue;
        }
        out.push_str(&text[last..from]);
        out.push_str(&e.new_text);
        last = to;
    }
    out.push_str(&text[last..]);
    out
}

/// Before / after text of one file (Replace › Preview).
pub fn preview(
    text: &str,
    query: &SearchQuery,
    replacement: &str,
    preserve: bool,
    only: Option<&[Pos]>,
) -> IdeResult<ReplacePreview> {
    let edits = replacement_edits(text, query, replacement, preserve, only)?;
    Ok(ReplacePreview { before: text.to_owned(), after: apply_edits(text, &edits), edits })
}

/// Replaces in every target through `host`, one atomic edit per file, checking
/// `cancel` between files. Per-file failures are reported and skipped; the
/// summary says how far it got.
pub fn replace_files(
    host: &dyn ReplaceHost,
    query: &SearchQuery,
    replacement: &str,
    preserve: bool,
    targets: &[ReplaceTarget],
    cancel: &CancellationToken,
    on_event: &dyn Fn(ReplaceEvent),
) -> IdeResult<ReplaceSummary> {
    replace_files_in_context(host, query, replacement, preserve, targets, None, &|_| Vec::new(), cancel, on_event)
}

/// [`replace_files`] honouring [`SearchQuery::context`] with the comments and string literals
/// `literals` finds, as [`crate::search_in_context`] does; without it every match is plain code.
/// `closed`: what the search reports in a file read as a closed one, see [`still_found`].
#[allow(clippy::too_many_arguments)]
pub fn replace_files_in_context(
    host: &dyn ReplaceHost,
    query: &SearchQuery,
    replacement: &str,
    preserve: bool,
    targets: &[ReplaceTarget],
    literals: Option<Literals<'_>>,
    closed: &dyn Fn(&Path) -> Vec<LineMatch>,
    cancel: &CancellationToken,
    on_event: &dyn Fn(ReplaceEvent),
) -> IdeResult<ReplaceSummary> {
    let literals = literals.filter(|_| query.context != SearchContext::Any);
    // Fail fast on an invalid pattern or replacement instead of once per file.
    crate::validate_replacement(query, replacement)?;
    let started = Instant::now();
    let total = targets.len() as u32;
    let mut summary = ReplaceSummary::default();
    for (i, target) in targets.iter().enumerate() {
        if cancel.is_cancelled() {
            summary.cancelled = true;
            break;
        }
        let done = i as u32 + 1;
        let (only, skip) = (target.only.as_deref(), target.skip.as_deref());
        if only.is_some_and(|o| o.is_empty()) {
            continue;
        }
        let mut edits = Vec::new();
        let mut skipped = 0;
        let result = host.edit_file(
            &target.path,
            &mut |text| {
                let found = match literals.map(|l| l(&target.path, text)) {
                    // No syntax tree: nothing is in a comment or string, as in the search.
                    Some(None) if query.context.needs_literals() => return Ok(Vec::new()),
                    found => found.map(Option::unwrap_or_default),
                };
                let kept;
                let only = match (only, target.found.as_deref()) {
                    (Some(only), Some(results)) => {
                        let closed = || closed(&target.path);
                        (kept, skipped) = still_found(text, query, found.as_deref(), only, results, &closed)?;
                        Some(kept.as_slice())
                    }
                    _ => only,
                };
                edits_except(text, query, replacement, preserve, only, skip, found.as_deref())
            },
            &mut edits,
        );
        match result {
            Ok(disk_conflict) => {
                summary.skipped += skipped;
                let n = edits.len() as u32;
                if n > 0 {
                    summary.files += 1;
                    summary.replacements += n;
                    summary.unsaved += u32::from(disk_conflict);
                }
                on_event(ReplaceEvent::File { path: target.path.clone(), replacements: n, edits, done, total });
            }
            Err(e) => {
                summary.failed += 1;
                on_event(ReplaceEvent::Failed { path: target.path.clone(), message: e.message, edits, done, total });
            }
        }
    }
    summary.elapsed_ms = started.elapsed().as_millis().min(u32::MAX as u128) as u32;
    Ok(summary)
}

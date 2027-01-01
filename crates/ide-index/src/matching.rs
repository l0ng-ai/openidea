//! IDEA-like fuzzy ranking over the in-memory index.
//!
//! Two phases: a parallel scan computes a cheap score for every candidate
//! (bit-mask pre-filter, nucleo score, exact/prefix boosts) and keeps the best
//! few; the survivors then get match indices, CamelHump and recency boosts and
//! are re-sorted.
//!
//! The scan streams the compact tables in `data` (`HotFiles`/`HotDirs`/`SymTable`):
//! only the hot fields per candidate and strings from contiguous arenas, with the
//! thread-local matcher and one UTF-32 buffer per scan rather than per candidate.

use crate::data::{DirRow, FileEntry, FileRow, IndexData, SymTable, char_mask};
use crate::{ClassDecl, FileMatch, SymbolFilter, SymbolMatch};
use ide_core::SymbolKind;
use nucleo_matcher::{Config, Matcher, Utf32Str, Utf32String};
use rayon::prelude::*;
use std::cell::RefCell;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use unicode_segmentation::UnicodeSegmentation;

const TIER_NAME: u32 = 1 << 20;
const EXACT: u32 = 4000;
const EXACT_STEM: u32 = 3000;
const PREFIX: u32 = 600;
const CASE_EXACT: u32 = 200;
/// An abbreviation, plus [`ABBREVIATION_HUMP`] per hump up to 4, less [`ABBREVIATION_SKIP`] per
/// skipped word up to 5: below [`PREFIX`].
const ABBREVIATION: u32 = 300;
const ABBREVIATION_HUMP: u32 = 60;
const ABBREVIATION_SKIP: u32 = 10;
/// Table size past which a name isn't checked (a 255-letter query against a 255-letter name).
const ABBREVIATION_CELLS: usize = 1 << 16;
const HUMP: u32 = 12;
const FIRST_AT_START: u32 = 40;
const RECENT_MAX: u32 = 900;
const TYPE_LIKE: u32 = 20;

thread_local! {
    static MATCHER: RefCell<Matcher> = RefCell::new(Matcher::new(Config::DEFAULT.match_paths()));
    /// An ASCII candidate with `_` read as `-`, for a folding [`Needle`].
    static FOLDED: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    /// Scratch table for [`abbreviation`].
    static ABBREVIATIONS: RefCell<Vec<(u32, u32)>> = const { RefCell::new(Vec::new()) };
    static ABBREVIATION_PATH: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
}

fn with_matcher<R>(f: impl FnOnce(&mut Matcher) -> R) -> R {
    MATCHER.with(|m| f(&mut m.borrow_mut()))
}

struct Needle {
    /// Lower-cased query text.
    lower: String,
    original: String,
    utf32: Utf32String,
    mask: u64,
    /// A file or folder needle with `-` or `_`: either matches both in a candidate
    /// (`bit_matcher` finds `bit-matcher/`); both sides are matched with `_` read as `-`.
    fold: bool,
}

impl Needle {
    fn new(s: &str) -> Self {
        let lower = s.to_lowercase();
        Self {
            mask: char_mask(&lower),
            utf32: Utf32String::from(lower.as_str()),
            lower,
            original: s.to_owned(),
            fold: false,
        }
    }

    /// A needle for file and folder names, whose `-` and `_` match each other.
    fn file(s: &str) -> Self {
        let mut needle = Self::new(s);
        needle.fold = needle.lower.contains(['-', '_']);
        if needle.fold {
            needle.utf32 = Utf32String::from(needle.lower.replace('_', "-").as_str());
        }
        needle
    }

    fn is_empty(&self) -> bool {
        self.lower.is_empty()
    }

    /// `hay` as the matcher reads it; for a folding needle, a copy with `_` as `-`.
    fn hay<'a>(&self, hay: &'a str, buf: &'a mut Vec<char>) -> Utf32Str<'a> {
        if !self.fold {
            return Utf32Str::new(hay, buf);
        }
        // The same characters `Utf32Str::new` would give, so match indices stay valid.
        if matches!(Utf32Str::new(hay, &mut *buf), Utf32Str::Ascii(_)) {
            buf.clear();
            buf.extend(hay.bytes().map(char::from));
        }
        for c in buf.iter_mut() {
            if *c == '_' {
                *c = '-';
            }
        }
        Utf32Str::Unicode(buf)
    }

    fn score(&self, m: &mut Matcher, hay: &str, buf: &mut Vec<char>) -> Option<u32> {
        m.fuzzy_match(self.hay(hay, buf), self.utf32.slice(..)).map(u32::from)
    }

    /// `hay` is pure ASCII: skip `Utf32Str::new`'s check and UTF-32 conversion.
    fn score_ascii(&self, m: &mut Matcher, hay: &str) -> Option<u32> {
        if !self.fold {
            return m.fuzzy_match(Utf32Str::Ascii(hay.as_bytes()), self.utf32.slice(..)).map(u32::from);
        }
        FOLDED.with_borrow_mut(|folded| {
            folded.clear();
            folded.extend(hay.bytes().map(|b| if b == b'_' { b'-' } else { b }));
            m.fuzzy_match(Utf32Str::Ascii(folded), self.utf32.slice(..)).map(u32::from)
        })
    }

    /// [`Self::indices`] in a name: an abbreviation highlights the split that earned its
    /// [`Self::name_boost`].
    fn name_indices(&self, m: &mut Matcher, hay: &str, buf: &mut Vec<char>, out: &mut Vec<u32>) -> Option<u32> {
        let s = self.indices(m, hay, buf, out)?;
        let (q, n) = (self.lower.as_bytes(), hay.as_bytes());
        if n.len() < q.len() || !n[..q.len()].eq_ignore_ascii_case(q) {
            abbreviation(n, self.original.as_bytes(), self.fold, Some(out));
        }
        Some(s)
    }

    fn indices(&self, m: &mut Matcher, hay: &str, buf: &mut Vec<char>, out: &mut Vec<u32>) -> Option<u32> {
        out.clear();
        let s = m.fuzzy_indices(self.hay(hay, buf), self.utf32.slice(..), out).map(u32::from);
        out.sort_unstable();
        out.dedup();
        s
    }

    /// Exact / prefix boosts against a candidate name.
    fn name_boost(&self, name: &str) -> u32 {
        let (q, n) = (self.lower.as_bytes(), name.as_bytes());
        let mut b = 0;
        if n.eq_ignore_ascii_case(q) {
            b += EXACT;
        } else if let Some(dot) = n.iter().position(|&b| b == b'.')
            && n[..dot].eq_ignore_ascii_case(q)
        {
            b += EXACT_STEM;
        } else if n.len() >= q.len() && n[..q.len()].eq_ignore_ascii_case(q) {
            b += PREFIX;
        }
        if b > 0 && name.as_bytes().starts_with(self.original.as_bytes()) {
            b += CASE_EXACT;
        }
        if b == 0 {
            b = ABBREVIATION_PATH.with_borrow_mut(|path| {
                let humps = abbreviation(n, self.original.as_bytes(), self.fold, Some(path));
                if humps == 0 {
                    return 0;
                }
                // Words the split skips, as IDEA's matcher counts them.
                let mut at = path.iter().peekable();
                let skipped = (0..=path[path.len() - 1] as usize)
                    .filter(|&j| at.next_if_eq(&&(j as u32)).is_none() && is_abbrev_start(n, j))
                    .count() as u32;
                ABBREVIATION + ABBREVIATION_HUMP * humps.min(4) - ABBREVIATION_SKIP * skipped.min(5)
            });
        }
        b
    }
}

/// A word of `s` starts at `j` for an abbreviation (IDEA's `NameUtil.isWordStart`): the start,
/// a capital after a non-capital or before a lower-case letter (`HTTP|Server`), the first digit
/// of a run, a lower-case letter after a separator.
fn is_abbrev_start(s: &[u8], j: usize) -> bool {
    if j == 0 {
        return true;
    }
    let (p, c) = (s[j - 1], s[j]);
    if c.is_ascii_uppercase() {
        !p.is_ascii_uppercase() || s.get(j + 1).is_some_and(u8::is_ascii_lowercase)
    } else if c.is_ascii_digit() {
        !p.is_ascii_digit()
    } else {
        c.is_ascii_lowercase() && !p.is_ascii_alphanumeric()
    }
}

/// IDEA's CamelHump abbreviation: the query splits into pieces that each begin a word of
/// `name` ([`is_abbrev_start`]), in order, the first at the name's start; an upper-case query
/// letter continues a piece only over a capital, so `SBA` abbreviates `SpringBootApplication`
/// but not `setBanner`. Returns the most humps a split has: the query's first letter and its
/// upper-case letters that start a word (IDEA's matcher ranks `AbstractApplicationContext` above
/// `ASM_IF_ACMPEQ` for `AAC`), or 0 when it doesn't abbreviate `name`. With `fold`, `-` and `_` match
/// each other, as for a folding [`Needle`]. ASCII only, as
/// [`Needle::name_boost`] is; O(query × name).
fn abbreviation(name: &[u8], q: &[u8], fold: bool, path: Option<&mut Vec<u32>>) -> u32 {
    let (n, m) = (name.len(), q.len());
    let eq = |a: u8, b: u8| a.eq_ignore_ascii_case(&b) || fold && matches!((a, b), (b'-' | b'_', b'-' | b'_'));
    if m < 2
        || n <= m
        || (m + 1) * (n + 1) > ABBREVIATION_CELLS
        || !name.is_ascii()
        || !q.is_ascii()
        || !eq(q[0], name[0])
    {
        return 0;
    }
    let w = n + 1;
    // With `q[k]` at `j`: (the humps of `q[k..]` + 1 when it continues a piece, the same when it
    // starts one), 0 when it can't.
    let step = |t: &[(u32, u32)], k: usize, j: usize| {
        let after = t[(k + 1) * w + j + 1].0;
        if after == 0 || !eq(q[k], name[j]) {
            return (0, 0);
        }
        let upper = q[k].is_ascii_uppercase();
        let cont = if !upper || name[j].is_ascii_uppercase() { after } else { 0 };
        (cont, if is_abbrev_start(name, j) { after + u32::from(upper) } else { 0 })
    };
    ABBREVIATIONS.with_borrow_mut(|t| {
        // `t[k * w + j]`: (1 + the most humps of `q[k..]` with `q[k - 1]` at `j - 1`, the same with
        // `q[k]` starting a piece at or after `j`); 0 when it can't match.
        // Every other cell is written before it is read.
        if t.len() < (m + 1) * w {
            t.resize((m + 1) * w, (0, 0));
        }
        t[m * w..(m + 1) * w].fill((1, 1));
        for k in (1..m).rev() {
            t[k * w + n] = (0, 0);
            for j in (0..n).rev() {
                let (cont, here) = step(t, k, j);
                let start = here.max(t[k * w + j + 1].1);
                t[k * w + j] = (cont.max(start), start);
            }
        }
        let humps = t[w + 1].0;
        if let Some(out) = path.filter(|_| humps > 0) {
            out.clear();
            out.push(0);
            let mut j = 1;
            for k in 1..m {
                let best = t[k * w + j].0;
                if step(t, k, j).0 != best {
                    while step(t, k, j).1 != best {
                        j += 1;
                    }
                }
                out.push(j as u32);
                j += 1;
            }
        }
        humps
    })
}

/// Nucleo positions in `hay` as the UTF-16 units the UI slices by (every IPC offset is UTF-16),
/// shifted by `base`. Like `Utf32Str::new`, a position is a byte when every grapheme starts
/// with an ASCII char and a grapheme otherwise; each covers all of its units.
fn utf16_indices(hay: &str, positions: &[u32], base: u32) -> Vec<u32> {
    if hay.is_ascii() {
        return positions.iter().map(|p| p + base).collect();
    }
    let mut buf = Vec::new();
    // (positions, UTF-16 units) of each grapheme, in order: a match on its first char marks it whole.
    let spans: Vec<(u32, u32)> = if matches!(Utf32Str::new(hay, &mut buf), Utf32Str::Ascii(_)) {
        hay.graphemes(true).map(|g| (g.len() as u32, g.encode_utf16().count() as u32)).collect()
    } else {
        hay.graphemes(true).map(|g| (1, g.encode_utf16().count() as u32)).collect()
    };
    let (mut out, mut pos, mut unit) = (Vec::with_capacity(positions.len()), 0, base);
    let mut next = positions.iter().copied().peekable();
    for (width, units) in spans {
        pos += width;
        if next.peek().is_some_and(|&p| p < pos) {
            out.extend(unit..unit + units);
            while next.next_if(|&p| p < pos).is_some() {}
        }
        unit += units;
    }
    out
}

/// Word starts in `s` (char indices): start, after a separator, lower→Upper, letter→digit.
fn hump_bonus(s: &str, indices: &[u32]) -> u32 {
    if indices.is_empty() {
        return 0;
    }
    // One pass over `s`: `indices` is sorted, and whether position `i` is a
    // word start only needs the char before it, so no `Vec<char>` is collected.
    let is_start = |prev: Option<char>, c: char| match prev {
        None => true,
        Some(p) => {
            !p.is_alphanumeric()
                || (p.is_lowercase() && c.is_uppercase())
                || (!p.is_ascii_digit() && c.is_ascii_digit())
        }
    };
    let (mut humps, mut next, mut first_start) = (0u32, 0usize, false);
    let (mut prev, mut at) = (None, 0u32);
    for c in s.chars() {
        if next < indices.len() && indices[next] == at {
            let started = is_start(prev, c);
            humps += u32::from(started);
            if next == 0 {
                first_start = started;
            }
            next += 1;
        }
        prev = Some(c);
        at += 1;
    }
    humps * HUMP + u32::from(first_start) * FIRST_AT_START
}

#[derive(Clone, Copy)]
struct Cand {
    slot: u32,
    sym: u32,
    score: u32,
    /// Candidate name/rel length: the first tie-break key, cached so ranking a pool
    /// does not chase it through the tables.
    len: u32,
}

fn keep_best(mut v: Vec<Cand>, k: usize, tiebreak: &impl Fn(&Cand, &Cand) -> Ordering) -> Vec<Cand> {
    if v.len() > k {
        v.select_nth_unstable_by(k, |a, b| b.score.cmp(&a.score).then_with(|| tiebreak(a, b)));
        v.truncate(k);
    }
    v
}

fn scan(
    data: &IndexData,
    pool: usize,
    tiebreak: &(impl Fn(&Cand, &Cand) -> Ordering + Sync),
    per_file: impl Fn(u32, &FileRow, &mut Matcher, &mut Vec<Cand>) + Sync,
) -> Vec<Cand> {
    scan_until(data, pool, tiebreak, &|| false, per_file).unwrap_or_default()
}

fn scan_until(
    data: &IndexData,
    pool: usize,
    tiebreak: &(impl Fn(&Cand, &Cand) -> Ordering + Sync),
    stopped: &(impl Fn() -> bool + Sync),
    per_file: impl Fn(u32, &FileRow, &mut Matcher, &mut Vec<Cand>) + Sync,
) -> Option<Vec<Cand>> {
    // One row per slot, so this is exactly the old scan over `files`: same item
    // order and count, and free slots are skipped exactly like `None` was, keeping
    // the pruning boundaries (and therefore the candidate pool) unchanged.
    data.hot
        .rows
        .par_iter()
        .enumerate()
        .with_min_len(256)
        .try_fold(Vec::new, |mut acc, (slot, row)| {
            if stopped() {
                return None;
            }
            if row.live {
                with_matcher(|m| per_file(slot as u32, row, m, &mut acc));
                if acc.len() >= pool * 2 {
                    acc = keep_best(acc, pool, tiebreak);
                }
            }
            Some(acc)
        })
        .try_reduce(Vec::new, |mut a, b| {
            a.extend(b);
            Some(if a.len() >= pool * 2 { keep_best(a, pool, tiebreak) } else { a })
        })
}

pub(crate) struct Recents<'a> {
    pub paths: &'a [PathBuf],
    /// Position of each path, so ranking a survivor does not scan the list.
    /// Duplicates keep their first position, like `position`.
    ranks: HashMap<&'a Path, usize>,
}

impl<'a> Recents<'a> {
    pub(crate) fn new(paths: &'a [PathBuf]) -> Self {
        let mut ranks = HashMap::with_capacity(paths.len());
        for (i, p) in paths.iter().enumerate() {
            ranks.entry(p.as_path()).or_insert(i);
        }
        Self { paths, ranks }
    }

    fn bonus(&self, path: &Path) -> u32 {
        self.ranks.get(path).map_or(0, |&r| RECENT_MAX.saturating_sub(r as u32 * 12))
    }
}

/// `Foo.kt:12:3` -> `Foo.kt`; `\` -> `/`; a pasted absolute path under `root` -> its project-relative
/// form; strips leading `./` and `/`.
fn normalize_file_query(q: &str, root: Option<&Path>) -> String {
    let mut q = q.trim().replace('\\', "/");
    // `\\?\C:\a` (verbatim) and `\\.\C:\a` name `C:/a`.
    if let Some(rest) = verbatim_target(&q) {
        q = rest.to_owned();
    }
    while let Some((head, tail)) = q.rsplit_once(':')
        && !tail.is_empty()
        && tail.bytes().all(|b| b.is_ascii_digit())
    {
        q = head.to_owned();
    }
    if let Some(root) = root
        && let Some(rel) = strip_root(&q, root)
    {
        q = rel;
    }
    let q = q.trim_start_matches("./").trim_start_matches('/');
    q.chars().filter(|c| !c.is_whitespace()).collect()
}

/// Path a `\\?\` / `\\.\` verbatim prefix points at, for a `/`-separated path.
fn verbatim_target(q: &str) -> Option<&str> {
    q.strip_prefix("//?/").or_else(|| q.strip_prefix("//./"))
}

/// `q` (already `/`-separated) below `root`, without the separating slash. A drive-letter root
/// compares like Windows, where case does not matter.
fn strip_root(q: &str, root: &Path) -> Option<String> {
    let root = root.to_string_lossy().replace('\\', "/");
    let root = verbatim_target(&root).unwrap_or(&root);
    let root = root.trim_end_matches('/');
    let windows = root.as_bytes().get(1) == Some(&b':');
    let head = q.get(..root.len())?;
    if head != root && !(windows && head.eq_ignore_ascii_case(root)) {
        return None;
    }
    match q.get(root.len()..)? {
        "" => Some(String::new()),
        tail => tail.strip_prefix('/').map(str::to_owned),
    }
}

enum FileQuery {
    Name(Needle),
    Path { dir: Needle, name: Needle },
}

pub(crate) fn find_files(
    data: &IndexData,
    recents: &Recents,
    query: &str,
    root: Option<&Path>,
    limit: usize,
) -> Vec<FileMatch> {
    if limit == 0 {
        return Vec::new();
    }
    let q = normalize_file_query(query, root);
    if q.is_empty() {
        return recents
            .paths
            .iter()
            .filter_map(|p| {
                let slot = data.slot(p)?;
                data.files[slot as usize].as_ref().map(|e| (slot, e))
            })
            .take(limit)
            .enumerate()
            .map(|(i, (slot, e))| FileMatch {
                path: e.path.to_path_buf().into(),
                rel_path: data.rel_of(slot).to_string(),
                score: (RECENT_MAX - i as u32).max(1),
                indices: Vec::new(),
            })
            .collect();
    }
    let fq = match q.rsplit_once('/') {
        Some((dir, name)) => FileQuery::Path { dir: Needle::file(dir), name: Needle::file(name) },
        None => FileQuery::Name(Needle::file(&q)),
    };
    let tiebreak = |a: &Cand, b: &Cand| a.len.cmp(&b.len).then_with(|| data.hot.rel(a.slot).cmp(data.hot.rel(b.slot)));
    let pool = limit * 4 + 64;
    let mut cands = scan(data, pool, &tiebreak, |slot, row, m, acc| {
        let mut buf = Vec::new();
        if let Some(score) = base_file_score(m, &fq, row, data.hot.text(), &mut buf) {
            acc.push(Cand { slot, sym: u32::MAX, score, len: row.rel.len });
        }
    });
    // Recent files always compete for the final ranking.
    with_matcher(|m| {
        let mut buf = Vec::new();
        for p in recents.paths {
            if data.get(p).is_none() {
                continue;
            }
            let Some(slot) = data.slot(p) else { continue };
            if cands.iter().any(|c| c.slot == slot) {
                continue;
            }
            let Some(row) = data.hot.row_of_slot(slot) else { continue };
            if let Some(score) = base_file_score(m, &fq, row, data.hot.text(), &mut buf) {
                cands.push(Cand { slot, sym: u32::MAX, score, len: row.rel.len });
            }
        }
    });
    let mut out: Vec<(u32, u32, Vec<u32>)> = with_matcher(|m| {
        let mut buf = Vec::new();
        cands
            .iter()
            .filter_map(|c| {
                let e = file(data, c.slot);
                let (indices, utf16) = file_indices(m, &fq, data, c.slot, &mut buf)?;
                let display_bonus = match &fq {
                    FileQuery::Name(_) if c.score >= TIER_NAME => {
                        let at_name = data.hot.rows[c.slot as usize].name_start_chars;
                        let name_idx: Vec<u32> = indices.iter().map(|i| i - at_name).collect();
                        hump_bonus(data.name_of(c.slot), &name_idx)
                    }
                    _ => hump_bonus(data.rel_of(c.slot), &indices),
                };
                Some((c.score + display_bonus + recents.bonus(&e.path), c.slot, utf16.unwrap_or(indices)))
            })
            .collect()
    });
    out.sort_by(|a, b| {
        let (ra, rb) = (data.rel_of(a.1), data.rel_of(b.1));
        b.0.cmp(&a.0).then_with(|| ra.len().cmp(&rb.len())).then_with(|| ra.cmp(rb))
    });
    out.truncate(limit);
    out.into_iter()
        .map(|(score, slot, indices)| FileMatch {
            path: file(data, slot).path.to_path_buf().into(),
            rel_path: data.rel_of(slot).to_string(),
            score,
            indices,
        })
        .collect()
}

/// Fuzzy folder search over the folders holding indexed files: folder-name matches beat
/// path matches; `/` in the query matches the whole path. `rel_path` ends in `/`.
pub(crate) fn find_dirs(data: &IndexData, query: &str, root: Option<&Path>, limit: usize) -> Vec<FileMatch> {
    let q = normalize_file_query(query, root);
    if limit == 0 || q.is_empty() {
        return Vec::new();
    }
    let by_path = q.contains('/');
    let needle = Needle::file(q.trim_end_matches('/'));
    let text = data.dirs_hot.text();
    // (score, rel without the trailing `/`, UTF-16 offset of the name when it matched by name)
    let (mut best, _): (Vec<_>, Vec<char>) = data
        .dirs_hot
        .rows
        .par_iter()
        .fold(
            || (Vec::new(), Vec::new()),
            |(mut found, mut buf), row: &DirRow| {
                let rel = row.rel(text);
                let trimmed = &rel[..rel.len() - 1];
                let name = &trimmed[row.name_start as usize..];
                with_matcher(|m| {
                    let hit = if !by_path
                        && needle.mask & row.name_mask == needle.mask
                        && let Some(s) = needle.score(m, name, &mut buf)
                    {
                        Some((
                            TIER_NAME + s * 4 + needle.name_boost(name),
                            Some(trimmed[..row.name_start as usize].encode_utf16().count() as u32),
                        ))
                    } else if needle.mask & row.rel_mask != needle.mask {
                        None
                    } else {
                        needle.score(m, trimmed, &mut buf).map(|s| (s, None))
                    };
                    if let Some((s, at)) = hit {
                        found.push((s, rel, row.path.as_path(), at));
                    }
                });
                (found, buf)
            },
        )
        .reduce(
            || (Vec::new(), Vec::new()),
            |mut a, b| {
                a.0.extend(b.0);
                a
            },
        );
    let order = |a: &(u32, &str, &Path, Option<u32>), b: &(u32, &str, &Path, Option<u32>)| {
        b.0.cmp(&a.0).then_with(|| a.1.len().cmp(&b.1.len())).then_with(|| a.1.cmp(b.1))
    };
    if best.len() > limit {
        best.select_nth_unstable_by(limit, order);
        best.truncate(limit);
    }
    // Match indices and the CamelHump bonus `find_files` gives, so equal matches rank alike.
    let mut out: Vec<FileMatch> = with_matcher(|m| {
        let (mut buf, mut idx) = (Vec::new(), Vec::new());
        best.into_iter()
            .map(|(score, rel, path, name_at)| {
                let trimmed = &rel[..rel.len() - 1];
                let (bonus, indices) = match name_at {
                    Some(at) => {
                        let name = &trimmed[trimmed.rfind('/').map_or(0, |i| i + 1)..];
                        needle.name_indices(m, name, &mut buf, &mut idx);
                        (hump_bonus(name, &idx), utf16_indices(name, &idx, at))
                    }
                    None => {
                        needle.indices(m, trimmed, &mut buf, &mut idx);
                        (hump_bonus(trimmed, &idx), utf16_indices(trimmed, &idx, 0))
                    }
                };
                FileMatch { path: path.to_path_buf().into(), rel_path: rel.to_owned(), score: score + bonus, indices }
            })
            .collect()
    });
    out.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| a.rel_path.len().cmp(&b.rel_path.len()))
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    out
}

fn file(data: &IndexData, slot: u32) -> &FileEntry {
    data.files[slot as usize].as_ref().expect("candidate slots are live")
}

fn base_file_score(m: &mut Matcher, q: &FileQuery, row: &FileRow, text: &str, buf: &mut Vec<char>) -> Option<u32> {
    // Strings are sliced only once their mask passes, so a rejected row costs two masks.
    match q {
        FileQuery::Name(n) => {
            if n.mask & row.name_mask == n.mask {
                let name = row.name(text);
                let s = if row.ascii { n.score_ascii(m, name) } else { n.score(m, name, buf) };
                if let Some(s) = s {
                    return Some(TIER_NAME + s * 4 + n.name_boost(name));
                }
            }
            if n.mask & row.rel_mask == n.mask {
                let rel = row.rel(text);
                return if row.ascii { n.score_ascii(m, rel) } else { n.score(m, rel, buf) };
            }
            None
        }
        FileQuery::Path { dir, name: n } => {
            let name_score = if n.is_empty() {
                0
            } else {
                if n.mask & row.name_mask != n.mask {
                    return None;
                }
                let name = row.name(text);
                let s = if row.ascii { n.score_ascii(m, name) } else { n.score(m, name, buf) }?;
                s * 4 + n.name_boost(name)
            };
            if dir.mask & row.dir_mask != dir.mask {
                return None;
            }
            let dir_str = row.dir(text);
            let dir_score = if row.ascii { dir.score_ascii(m, dir_str) } else { dir.score(m, dir_str, buf) }?;
            Some(TIER_NAME + name_score + dir_score)
        }
    }
}

/// Match positions within the file's `rel`: the matcher's, for ranking, and UTF-16 units
/// for the UI (`None` when the rel is ASCII, where the two are the same).
fn file_indices(
    m: &mut Matcher,
    q: &FileQuery,
    data: &IndexData,
    slot: u32,
    buf: &mut Vec<char>,
) -> Option<(Vec<u32>, Option<Vec<u32>>)> {
    let (rel, name, dir, name_chars) = {
        let row = &data.hot.rows[slot as usize];
        let rel = data.rel_of(slot);
        (rel, row.name(data.hot.text()), &rel[..row.name_start as usize], row.name_start_chars)
    };
    let (mut idx, mut out) = (Vec::new(), Vec::new());
    let mut out16 = (!rel.is_ascii()).then(Vec::new);
    let mut add = |hay: &str, idx: &[u32], at_name: bool| {
        out.extend(idx.iter().map(|i| i + if at_name { name_chars } else { 0 }));
        if let Some(out16) = &mut out16 {
            let base = if at_name { dir.encode_utf16().count() as u32 } else { 0 };
            out16.extend(utf16_indices(hay, idx, base));
        }
    };
    match q {
        FileQuery::Name(n) => {
            if n.name_indices(m, name, buf, &mut idx).is_some() {
                add(name, &idx, true);
            } else {
                n.indices(m, rel, buf, &mut idx)?;
                add(rel, &idx, false);
            }
        }
        FileQuery::Path { dir: dir_n, name: name_n } => {
            dir_n.indices(m, dir, buf, &mut idx)?;
            add(dir, &idx, false);
            if !name_n.is_empty() {
                name_n.name_indices(m, name, buf, &mut idx)?;
                add(name, &idx, true);
            }
        }
    }
    Some((out, out16))
}

fn symbol_score(
    m: &mut Matcher,
    name: &Needle,
    container: Option<&Needle>,
    syms: &SymTable,
    i: u32,
    buf: &mut Vec<char>,
) -> Option<u32> {
    let symbol = syms.name(i);
    let mut score = if name.is_empty() { 0 } else { name.score(m, symbol, buf)? * 4 };
    score += name.name_boost(symbol);
    if let Some(cq) = container {
        let c = syms.container(i)?;
        if cq.mask & char_mask(c) != cq.mask {
            return None;
        }
        score += cq.score(m, c, buf)? + cq.name_boost(c) / 4;
    }
    if syms.kind(i).is_type_like() {
        score += TYPE_LIKE;
    }
    Some(score)
}

/// What separates a symbol from its container in a query. Languages differ (`Foo::bar`,
/// `App\Foo`), and routes write `foo/bar`.
const SYMBOL_SEPARATORS: [&str; 5] = ["::", "#", ".", "/", "\\"];

/// `Foo.bar`, `Foo::bar`, `Foo#bar`, `foo/bar`, `App\Foo` -> (container `Foo`, name `bar`).
fn split_symbol_query(q: &str) -> (Option<&str>, &str) {
    let last = SYMBOL_SEPARATORS.iter().filter_map(|sep| Some((q.rfind(sep).filter(|&at| at > 0)?, sep.len()))).max();
    let Some((at, len)) = last else { return (None, q) };
    let container = &q[..at];
    let tail = container.rsplit(['.', ':', '#', '/', '\\']).find(|part| !part.is_empty());
    (Some(tail.unwrap_or(container)), &q[at + len..])
}

pub(crate) fn find_symbols(
    data: &IndexData,
    recents: &Recents,
    query: &str,
    filter: SymbolFilter,
    limit: usize,
) -> Vec<SymbolMatch> {
    find_symbols_until(data, recents, query, filter, limit, &|_| true, &|| false).unwrap_or_default()
}

pub(crate) fn find_symbols_until(
    data: &IndexData,
    recents: &Recents,
    query: &str,
    filter: SymbolFilter,
    limit: usize,
    include: &(impl Fn(&Path) -> bool + Sync),
    stopped: &(impl Fn() -> bool + Sync),
) -> Option<Vec<SymbolMatch>> {
    let q: String = query.trim().chars().filter(|c| !c.is_whitespace()).collect();
    if q.is_empty() || limit == 0 {
        return Some(Vec::new());
    }
    let (container, name) = split_symbol_query(&q);
    let found = find_split_symbols(data, recents, container, name, filter, limit, include, stopped)?;
    // A name may hold a slash itself, such as the make target `build/app`.
    if found.is_empty() && container.is_some() && q.contains(['/', '\\']) {
        return find_split_symbols(data, recents, None, &q, filter, limit, include, stopped);
    }
    Some(found)
}

#[allow(clippy::too_many_arguments)]
fn find_split_symbols(
    data: &IndexData,
    recents: &Recents,
    container_q: Option<&str>,
    name_q: &str,
    filter: SymbolFilter,
    limit: usize,
    include: &(impl Fn(&Path) -> bool + Sync),
    stopped: &(impl Fn() -> bool + Sync),
) -> Option<Vec<SymbolMatch>> {
    let name = Needle::new(name_q);
    let container = container_q.map(Needle::new);
    let syms = &data.syms;
    let tiebreak = |a: &Cand, b: &Cand| a.len.cmp(&b.len).then_with(|| data.hot.rel(a.slot).cmp(data.hot.rel(b.slot)));
    let pool = limit * 4 + 64;
    let cands = scan_until(data, pool, &tiebreak, stopped, |slot, row, m, acc| {
        // Whole-file pre-filter: when the union of the file's symbol masks
        // already misses a query character, no symbol can match.
        if row.sym_len == 0 || name.mask & row.sym_mask != name.mask {
            return;
        }
        let e = file(data, slot);
        if !include(&e.path) {
            return;
        }
        let mut buf = Vec::new();
        for (k, head) in syms.heads(row.sym_start, row.sym_len).iter().enumerate() {
            if stopped() {
                break;
            }
            if filter == SymbolFilter::Types && !syms.kind(row.sym_start + k as u32).is_type_like() {
                continue;
            }
            if name.mask & head.mask != name.mask {
                continue;
            }
            let i = row.sym_start + k as u32;
            if let Some(score) = symbol_score(m, &name, container.as_ref(), syms, i, &mut buf) {
                acc.push(Cand { slot, sym: i, score, len: head.name.len });
            }
        }
    })?;
    if stopped() {
        return None;
    }
    let mut out: Vec<(u32, Cand, Vec<u32>)> = with_matcher(|m| {
        let mut buf = Vec::new();
        cands
            .into_iter()
            .take_while(|_| !stopped())
            .filter_map(|c| {
                let symbol = syms.name(c.sym);
                let e = file(data, c.slot);
                let mut idx = Vec::new();
                if !name.is_empty() {
                    name.name_indices(m, symbol, &mut buf, &mut idx)?;
                }
                let bonus = hump_bonus(symbol, &idx) + recents.bonus(&e.path) / 4;
                Some((c.score + bonus, c, idx))
            })
            .collect()
    });
    out.sort_by(|a, b| {
        b.0.cmp(&a.0).then_with(|| tiebreak(&a.1, &b.1)).then_with(|| syms.range(a.1.sym).cmp(&syms.range(b.1.sym)))
    });
    out.truncate(limit);
    let results = out
        .into_iter()
        .map(|(score, c, indices)| {
            let e = file(data, c.slot);
            SymbolMatch {
                name: syms.name(c.sym).to_string(),
                kind: syms.kind(c.sym),
                container: syms.container(c.sym).map(str::to_owned),
                path: e.path.to_path_buf().into(),
                rel_path: data.rel_of(c.slot).to_string(),
                range: syms.range(c.sym),
                definition: syms.definition(c.sym),
                flavor: syms.flavor(c.sym),
                score,
                indices: utf16_indices(syms.name(c.sym), &indices, 0),
            }
        })
        .collect();
    (!stopped()).then_some(results)
}

/// Every class declaration with the base names written in its source.
pub(crate) fn class_decls(data: &IndexData) -> Vec<ClassDecl> {
    let classes: usize = data
        .hot
        .rows
        .iter()
        .filter(|row| row.live)
        .map(|row| {
            (row.sym_start..row.sym_start + row.sym_len).filter(|&i| data.syms.kind(i) == SymbolKind::Class).count()
        })
        .sum();
    let mut out = Vec::with_capacity(classes);
    for (_slot, entry, row) in data.live() {
        for i in row.sym_start..row.sym_start + row.sym_len {
            if data.syms.kind(i) != SymbolKind::Class {
                continue;
            }
            out.push(ClassDecl {
                path: entry.path.to_path_buf(),
                name: data.syms.name(i).to_owned(),
                range: data.syms.range(i),
                bases: data.syms.bases(i).split('\0').filter(|b| !b.is_empty()).map(str::to_owned).collect(),
            });
        }
    }
    out
}

/// Normalized byte prefix of `root` for fast Unix prefix matching without re-parsing
/// `Path::components()` on every indexed file.
#[cfg(unix)]
fn root_prefix(root: &Path) -> Option<Vec<u8>> {
    use std::os::unix::ffi::OsStrExt;
    let clean: PathBuf = root.components().collect();
    let bytes = clean.as_os_str().as_bytes();
    (!bytes.is_empty()).then(|| bytes.to_vec())
}

#[cfg(not(unix))]
fn root_prefix(_root: &Path) -> Option<Vec<u8>> {
    None
}

#[inline]
fn path_starts_with(path: &Path, root: &Path, prefix: Option<&[u8]>) -> bool {
    #[cfg(unix)]
    if let Some(prefix) = prefix {
        use std::os::unix::ffi::OsStrExt;
        let bytes = path.as_os_str().as_bytes();
        if bytes.starts_with(prefix) {
            return bytes.len() == prefix.len() || prefix == b"/" || bytes[prefix.len()] == b'/';
        }
        // Only fall back to `Path::starts_with` if `path` itself has unnormalized segments.
        if !bytes.windows(2).any(|w| w == b"//" || w == b"/.") {
            return false;
        }
    }
    let _ = prefix;
    path.starts_with(root)
}

#[inline]
fn exact_sym_hash(mask: u64, len: u32) -> u64 {
    mask.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ (len as u64).wrapping_mul(0xBF58_476D_1CE4_E5B9)
}

/// Symbols named exactly `name` (and of `kind`, when given), by path then position.
pub(crate) fn symbols_named(data: &IndexData, name: &str, kind: Option<SymbolKind>, limit: usize) -> Vec<SymbolMatch> {
    symbols_named_within(data, name, kind, &[], limit)
}

/// Symbols named exactly `name` (and of `kind`, when given) whose file is inside one of
/// `roots` (empty = every indexed file), by path then position. Filtering while walking
/// entries keeps symbols outside the roots from materialising or filling the cap.
pub(crate) fn symbols_named_within(
    data: &IndexData,
    name: &str,
    kind: Option<SymbolKind>,
    roots: &[PathBuf],
    limit: usize,
) -> Vec<SymbolMatch> {
    if limit == 0 {
        return Vec::new();
    }
    let mask = char_mask(name);
    let name_len = name.len() as u32;
    let prefixes: Vec<Option<Vec<u8>>> = roots.iter().map(|r| root_prefix(r)).collect();
    let syms = &data.syms;
    let mut hits: Vec<(u32, u32)> = data
        .hot
        .rows
        .par_iter()
        .enumerate()
        .with_min_len(256)
        .fold(Vec::new, |mut acc, (slot, row)| {
            if !row.live || row.sym_len == 0 || (mask & row.sym_mask) != mask {
                return acc;
            }
            let e = file(data, slot as u32);
            if !roots.is_empty()
                && !roots.iter().zip(&prefixes).any(|(root, p)| path_starts_with(&e.path, root, p.as_deref()))
            {
                return acc;
            }
            for (k, head) in syms.heads(row.sym_start, row.sym_len).iter().enumerate() {
                if head.name.len != name_len || head.mask != mask {
                    continue;
                }
                let at = row.sym_start + k as u32;
                if kind.is_none_or(|want| syms.kind(at) == want) && syms.name(at) == name {
                    acc.push((slot as u32, at));
                }
            }
            acc
        })
        .reduce(Vec::new, |mut a, b| {
            a.extend(b);
            a
        });
    hits.sort_by(|&(sa, ia), &(sb, ib)| {
        data.hot.rel(sa).cmp(data.hot.rel(sb)).then_with(|| syms.range(ia).cmp(&syms.range(ib)))
    });
    hits.truncate(limit);
    hits.into_iter()
        .map(|(slot, i)| {
            let e = file(data, slot);
            SymbolMatch {
                name: syms.name(i).to_string(),
                kind: syms.kind(i),
                container: syms.container(i).map(str::to_owned),
                path: e.path.to_path_buf().into(),
                rel_path: data.rel_of(slot).to_string(),
                range: syms.range(i),
                definition: syms.definition(i),
                flavor: syms.flavor(i),
                score: 0,
                indices: Vec::new(),
            }
        })
        .collect()
}

/// Symbols of `kind` whose name starts with `prefix` (CSS custom properties: `--`), by path
/// then position.
pub(crate) fn symbols_prefixed(data: &IndexData, prefix: &str, kind: SymbolKind, limit: usize) -> Vec<SymbolMatch> {
    let syms = &data.syms;
    let mut out: Vec<SymbolMatch> = data
        .live()
        .flat_map(|(slot, e, row)| {
            (row.sym_start..row.sym_start + row.sym_len)
                .filter(|&i| syms.kind(i) == kind && syms.name(i).starts_with(prefix))
                .map(move |i| SymbolMatch {
                    name: syms.name(i).to_string(),
                    kind,
                    container: syms.container(i).map(str::to_owned),
                    path: e.path.to_path_buf().into(),
                    rel_path: data.rel_of(slot).to_string(),
                    range: syms.range(i),
                    definition: syms.definition(i),
                    flavor: syms.flavor(i),
                    score: 0,
                    indices: Vec::new(),
                })
        })
        .collect();
    out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path).then_with(|| a.range.cmp(&b.range)));
    out.truncate(limit);
    out
}

/// Symbols named exactly one of `names` whose file is inside `root`, at most `limit` per
/// name, by path then position: one parallel walk over the index for every name an agent reply shows.
pub(crate) fn symbols_named_any(data: &IndexData, names: &[String], root: &Path, limit: usize) -> Vec<SymbolMatch> {
    if names.is_empty() || limit == 0 {
        return Vec::new();
    }
    let mut wanted: std::collections::HashSet<&str> = std::collections::HashSet::with_capacity(names.len());
    let mut len_bits = 0u64;
    let mut bloom = [0u64; 32];
    let mut single_mask = 0u64;
    for name in names {
        let s = name.as_str();
        if !wanted.insert(s) {
            continue;
        }
        let mask = char_mask(s);
        let len = s.len() as u32;
        single_mask = mask;
        len_bits |= 1u64 << len.min(63);
        let h = exact_sym_hash(mask, len);
        let b1 = ((h >> 53) & 2047) as usize;
        let b2 = ((h >> 42) & 2047) as usize;
        bloom[b1 >> 6] |= 1u64 << (b1 & 63);
        bloom[b2 >> 6] |= 1u64 << (b2 & 63);
    }
    let only_one = (wanted.len() == 1).then_some(single_mask);
    let prefix = root_prefix(root);
    let syms = &data.syms;
    let mut hits: Vec<(u32, u32)> = data
        .hot
        .rows
        .par_iter()
        .enumerate()
        .with_min_len(256)
        .fold(Vec::new, |mut acc, (slot, row)| {
            if !row.live || row.sym_len == 0 {
                return acc;
            }
            if let Some(m) = only_one
                && (m & row.sym_mask) != m
            {
                return acc;
            }
            let entry = file(data, slot as u32);
            if !path_starts_with(&entry.path, root, prefix.as_deref()) {
                return acc;
            }
            for (k, head) in syms.heads(row.sym_start, row.sym_len).iter().enumerate() {
                if (len_bits & (1u64 << head.name.len.min(63))) == 0 {
                    continue;
                }
                let h = exact_sym_hash(head.mask, head.name.len);
                let b1 = ((h >> 53) & 2047) as usize;
                let b2 = ((h >> 42) & 2047) as usize;
                if (bloom[b1 >> 6] & (1u64 << (b1 & 63))) == 0 || (bloom[b2 >> 6] & (1u64 << (b2 & 63))) == 0 {
                    continue;
                }
                let at = row.sym_start + k as u32;
                if wanted.contains(syms.name(at)) {
                    acc.push((slot as u32, at));
                }
            }
            acc
        })
        .reduce(Vec::new, |mut a, b| {
            a.extend(b);
            a
        });
    hits.sort_by(|&(sa, ia), &(sb, ib)| {
        data.hot.rel(sa).cmp(data.hot.rel(sb)).then_with(|| syms.range(ia).cmp(&syms.range(ib)))
    });
    let mut kept: HashMap<&str, usize> = HashMap::with_capacity(wanted.len());
    let mut out = Vec::with_capacity(hits.len().min(wanted.len().saturating_mul(limit)));
    for (slot, at) in hits {
        let name = syms.name(at);
        let count = kept.entry(name).or_default();
        if *count >= limit {
            continue;
        }
        *count += 1;
        let entry = file(data, slot);
        out.push(SymbolMatch {
            name: name.to_string(),
            kind: syms.kind(at),
            container: syms.container(at).map(str::to_owned),
            path: entry.path.to_path_buf().into(),
            rel_path: data.rel_of(slot).to_string(),
            range: syms.range(at),
            definition: syms.definition(at),
            flavor: syms.flavor(at),
            score: 0,
            indices: Vec::new(),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data::NewFile;

    #[test]
    fn normalizes_queries() {
        let root = Path::new("E:/work/sample");
        assert_eq!(normalize_file_query(" ./src\\main.rs:12:4 ", None), "src/main.rs");
        assert_eq!(normalize_file_query("/a b", None), "ab");
        // A pasted absolute path names an indexed file (#4079 follow-up).
        assert_eq!(normalize_file_query(r"E:\work\sample\pkg\Config.go", Some(root)), "pkg/Config.go");
        assert_eq!(normalize_file_query(r"e:/WORK/sample\pkg/Config.go", Some(root)), "pkg/Config.go");
        assert_eq!(normalize_file_query(r"\\?\E:\work\sample\src\App.kt", Some(root)), "src/App.kt");
        assert_eq!(normalize_file_query(r"E:\work\sample\pkg\Config.go:12:4", Some(root)), "pkg/Config.go");
        // Outside the project, and a POSIX root, keep the path as given.
        assert_eq!(normalize_file_query(r"E:\elsewhere\x.go", Some(root)), "E:/elsewhere/x.go");
        assert_eq!(normalize_file_query("/home/me/Src/a.rs", Some(Path::new("/home/me/src"))), "home/me/Src/a.rs");
        assert_eq!(normalize_file_query("/home/me/src/a.rs", Some(Path::new("/home/me/src"))), "a.rs");
        assert_eq!(split_symbol_query("Order.save"), (Some("Order"), "save"));
        assert_eq!(split_symbol_query("a::b::C::new"), (Some("C"), "new"));
        assert_eq!(split_symbol_query(r"\app\admin\order\Order::index"), (Some("Order"), "index"));
        assert_eq!(split_symbol_query("order/order/index"), (Some("order"), "index"));
        assert_eq!(split_symbol_query("order.order/index"), (Some("order"), "index"));
        assert_eq!(split_symbol_query(r"App\Models\User"), (Some("Models"), "User"));
        assert_eq!(split_symbol_query("/users"), (None, "/users"));
        assert_eq!(split_symbol_query("save"), (None, "save"));
        assert_eq!(split_symbol_query(".save"), (None, ".save"));
    }

    #[test]
    fn abbreviations() {
        for row in include_str!("../tests/fixtures/abbreviations.txt").lines().filter(|l| !l.starts_with('#')) {
            let f: Vec<&str> = row.split('\t').collect();
            let humps = f.get(3).map_or(0, |p| p.parse().unwrap());
            let mut path = Vec::new();
            assert_eq!(abbreviation(f[0].as_bytes(), f[1].as_bytes(), false, Some(&mut path)), humps, "{row}");
            if humps > 0 {
                assert_eq!(path.iter().map(u32::to_string).collect::<Vec<_>>().join(","), f[2], "{row}");
            }
        }
        // A file needle's `-` and `_` match each other.
        assert_eq!(abbreviation(b"foo-BarQuery.rs", b"foo_BQ", true, None), 3);
        assert_eq!(abbreviation(b"foo-BarQuery.rs", b"foo_BQ", false, None), 0);
        // Each pair of positions is checked once.
        assert_eq!(
            0,
            abbreviation(
                format!("{}z", "Ab".repeat(120)).as_bytes(),
                format!("{}Z", "A".repeat(100)).as_bytes(),
                false,
                None
            )
        );
        assert_eq!(
            0,
            abbreviation(
                format!("{}xz", "_".repeat(250)).as_bytes(),
                format!("{}z", "_".repeat(200)).as_bytes(),
                false,
                None
            )
        );
        // Past the table's size limit, a name isn't checked.
        assert_eq!(
            abbreviation(
                format!("{}Z", "Ab".repeat(400)).as_bytes(),
                format!("{}Z", "A".repeat(200)).as_bytes(),
                false,
                None
            ),
            0
        );
    }

    #[test]
    fn humps() {
        assert!(hump_bonus("OrderController", &[0, 5, 6]) > hump_bonus("OrderController", &[0, 3, 6]));
        assert_eq!(hump_bonus("abc", &[]), 0);
    }

    fn index(rels: &[&str]) -> IndexData {
        let mut data = IndexData::default();
        for rel in rels {
            let record =
                crate::data::FileRecord { mtime: 0, size: 0, hash: [0; 32], symbols: Vec::new(), ignored: false };
            let (entry, symbols) = NewFile::new(Path::new("/p").join(rel), (*rel).to_owned(), record);
            data.insert(entry, symbols);
        }
        data
    }

    fn files(data: &IndexData, q: &str) -> Vec<String> {
        find_files(data, &Recents::new(&[]), q, None, 20).into_iter().map(|m| m.rel_path).collect()
    }

    fn dirs(data: &IndexData, q: &str) -> Vec<String> {
        find_dirs(data, q, None, 20).into_iter().map(|m| m.rel_path).collect()
    }

    #[test]
    fn dash_and_underscore_match_each_other_in_file_and_folder_names() {
        let data =
            index(&["bit-matcher/lib.rs", "line_parser/lib.rs", "docs/token-stream.rs", "docs/frame_sampler.rs"]);
        assert_eq!(dirs(&data, "bit_matcher"), ["bit-matcher/"]);
        assert_eq!(dirs(&data, "line-parser"), ["line_parser/"]);
        assert_eq!(files(&data, "token_stream"), ["docs/token-stream.rs"]);
        assert_eq!(files(&data, "frame-sampler"), ["docs/frame_sampler.rs"]);
        assert_eq!(files(&data, "docs/token_stream"), ["docs/token-stream.rs"]);
        // As before: a space or no separator matches any; `.` is not a word separator here.
        assert_eq!(dirs(&data, "bit matcher"), ["bit-matcher/"]);
        assert_eq!(dirs(&data, "bitmatcher"), ["bit-matcher/"]);
        assert!(dirs(&data, "bit.matcher").is_empty());
    }

    #[test]
    fn the_exact_separator_ranks_first() {
        let data = index(&["src/bit-matcher.rs", "src/bit_matcher.rs"]);
        assert_eq!(files(&data, "bit_matcher"), ["src/bit_matcher.rs", "src/bit-matcher.rs"]);
        assert_eq!(files(&data, "bit-matcher"), ["src/bit-matcher.rs", "src/bit_matcher.rs"]);
    }

    #[test]
    fn highlights_the_other_separator() {
        let data = index(&["bit-matcher/lib.rs", "docs/token-stream.rs"]);
        assert_eq!(find_dirs(&data, "bit_matcher", None, 1)[0].indices, (0..11).collect::<Vec<u32>>());
        let file = &find_files(&data, &Recents::new(&[]), "token_stream", None, 1)[0];
        assert_eq!(file.indices, (5..17).collect::<Vec<u32>>());
    }

    #[test]
    fn indices_are_utf16_units_of_the_displayed_path() {
        let found =
            |path: &str, q: &str| find_files(&index(&[path]), &Recents::new(&[]), q, None, 1)[0].indices.clone();
        let units = |r: std::ops::Range<u32>| r.collect::<Vec<u32>>();
        // An astral char before the match: one char, two UTF-16 units.
        assert_eq!(found("🚀docs/readme.md", "readme"), units(7..13));
        assert_eq!(found("🚀docs/readme.md", "docs/readme"), [units(2..6), units(7..13)].concat());
        // A matched astral char covers both of its units.
        assert_eq!(found("notes/𠮷野.md", "𠮷"), units(6..8));
        // The matcher counts graphemes: an emoji with a variation selector is one position.
        assert_eq!(found("notes/❤️readme.md", "readme"), units(8..14));
        // ...and bytes when every grapheme starts with an ASCII char (a decomposed é).
        assert_eq!(found("x/cafe\u{301}-readme.md", "readme"), units(8..14));
        // A matched base letter takes its combining mark along.
        assert_eq!(found("x/cafe\u{301}.md", "cafe"), units(2..7));
        let data = index(&["🚀docs/readme.md"]);
        assert_eq!(find_dirs(&data, "docs", None, 1)[0].indices, units(2..6));
    }
}

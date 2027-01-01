//! In-memory index: one slot per file, with compact query-time tables derived from it.
//!
//! Queries never walk the fat `FileEntry` structs: `HotFiles`, `HotDirs` and `SymTable` hold
//! only the fields a scan needs, packed in dense rows with interned strings, so a query
//! streams contiguous memory instead of chasing `Box<[Sym]>` / `Box<str>` pointers.
//! They are plain data, updated eagerly by `insert`/`remove` (every mutation needs `&mut
//! IndexData`), and all queries run under the `IndexData` read lock: a scan therefore sees
//! one consistent snapshot, and the only "invalidation" is the update itself. Space left
//! behind by replaced/removed entries is reclaimed by compaction inside `insert`/`remove`
//! once it dominates the table, and by `shrink`.

use crate::lookup::NameTable;
use ide_core::{Range, SymbolKind, TypeFlavor};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::hash::Hash;
use std::ops::Range as IndexRange;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Bit set of the (lower-cased) ASCII letters/digits/punctuation present in a
/// string; a cheap pre-filter before fuzzy matching (query mask ⊆ haystack mask).
pub(crate) fn char_mask(s: &str) -> u64 {
    let mut m = 0u64;
    for b in s.bytes() {
        m |= mask_bit(b);
    }
    m
}

/// A relative index key must stay below the project root.
pub(crate) fn safe_rel(rel: &str) -> bool {
    let mut any = false;
    for component in Path::new(rel).components() {
        if matches!(component, std::path::Component::Normal(_)) {
            any = true;
        } else {
            return false;
        }
    }
    any
}

#[inline]
pub(crate) fn mask_bit(b: u8) -> u64 {
    match b.to_ascii_lowercase() {
        c @ b'a'..=b'z' => 1 << (c - b'a'),
        c @ b'0'..=b'9' => 1 << (26 + c - b'0'),
        // One bit: file and folder matching takes `-` and `_` for each other.
        b'_' | b'-' => 1 << 36,
        b'.' => 1 << 38,
        b'/' => 1 << 39,
        b'$' => 1 << 40,
        b':' => 1 << 41,
        b'~' => 1 << 42,
        b'#' => 1 << 43,
        b if b >= 0x80 => 1 << 63,
        _ => 0,
    }
}

/// Spans are `u32`-addressed and [`Span::NONE`] starts at `u32::MAX`, so a text arena
/// must stay below that length.
#[cfg(not(test))]
const ARENA_LIMIT: usize = u32::MAX as usize;

#[cfg(not(test))]
#[inline]
fn arena_limit() -> usize {
    ARENA_LIMIT
}

#[cfg(test)]
thread_local! {
    static TEST_ARENA_LIMIT: std::cell::Cell<usize> = const { std::cell::Cell::new(u32::MAX as usize) };
}

/// Tests shrink the limit so they can reach it without gigabytes of text.
#[cfg(test)]
fn arena_limit() -> usize {
    TEST_ARENA_LIMIT.get()
}

/// A substring of an interned text arena.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub(crate) struct Span {
    pub start: u32,
    pub len: u32,
}

impl Span {
    /// A slice of nothing; used for optional fields (`None` containers).
    pub(crate) const NONE: Span = Span { start: u32::MAX, len: 0 };

    /// Appends `s` to `arena`, returning the span it will occupy.
    ///
    /// [`IndexData::insert`] leaves out a file that would not fit, so this only
    /// guards the invariant: a wrapped span would make [`Self::get`] slice
    /// unrelated text, or panic far from the actual cause.
    #[inline]
    fn of(arena: &str, s: &str) -> Self {
        assert!(arena.len() + s.len() < arena_limit(), "index text arena exceeded the 4 GiB span limit");
        Self { start: arena.len() as u32, len: s.len() as u32 }
    }

    #[inline]
    pub(crate) fn get(self, arena: &str) -> &str {
        &arena[self.start as usize..(self.start + self.len) as usize]
    }
}

/// Persisted per-file record (postcard in redb, keyed by the relative path).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(crate) struct FileRecord {
    pub mtime: u64,
    pub size: u64,
    pub hash: [u8; 32],
    pub symbols: Vec<StoredSymbol>,
    /// Matched by an ignore file: listed by name only (no hash, no symbols).
    pub ignored: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct StoredSymbol {
    pub name: String,
    pub kind: SymbolKind,
    pub container: Option<String>,
    pub range: Range,
    /// Whether the declaration carries its implementation (not a C/C++ prototype).
    #[serde(default)]
    pub definition: bool,
    /// Base names of a class definition; empty for every other symbol.
    #[serde(default)]
    pub bases: Vec<String>,
    /// Kotlin `object`, `annotation class` or `abstract class`; `None` for every other symbol.
    #[serde(default)]
    pub flavor: Option<TypeFlavor>,
}

/// A symbol whose strings already lie in the arena [`IndexData::load_bulk`] takes over.
pub(crate) struct SpanSymbol {
    pub name: Span,
    pub container: Span,
    /// Base names joined with `'\0'`; [`Span::NONE`] when the symbol has none.
    pub bases: Span,
    pub kind: SymbolKind,
    pub range: Range,
    pub definition: bool,
    pub flavor: Option<TypeFlavor>,
}

/// A symbol resolved out of [`SymTable`].
pub(crate) struct SymRef<'a> {
    pub name: &'a str,
    pub kind: SymbolKind,
    pub container: Option<&'a str>,
    pub range: Range,
    pub definition: bool,
    /// Base names joined with `'\0'`; empty when the symbol has none.
    pub bases: &'a str,
    pub flavor: Option<TypeFlavor>,
}

/// A cold entry: everything a non-query reader needs. The rel text, the name
/// offsets and masks and the symbol range live in the hot row only
/// ([`FileRow`]); [`IndexData`] exposes them per slot.
pub(crate) struct FileEntry {
    pub path: Arc<Path>,
    pub mtime: u64,
    pub size: u64,
    pub hash: [u8; 32],
}

/// A file handed to [`IndexData::insert`]: the cold entry plus the rel its hot
/// row is built from. Kept out of [`FileEntry`] so the text is stored once.
pub(crate) struct NewFile {
    pub entry: FileEntry,
    /// `/`-separated path relative to the root, as displayed.
    pub rel: Box<str>,
    pub ignored: bool,
}

impl NewFile {
    /// Splits a record into the file to insert and its symbols; the symbols are flattened
    /// into the index-wide [`SymTable`] by [`IndexData::insert`].
    pub(crate) fn new(path: PathBuf, rel: String, record: FileRecord) -> (Self, Vec<StoredSymbol>) {
        let ignored = record.ignored;
        let (entry, symbols) = FileEntry::new(path, record);
        (Self { entry, rel: rel.into_boxed_str(), ignored }, symbols)
    }

    pub(crate) fn name(&self) -> &str {
        &self.rel[self.rel.rfind('/').map_or(0, |i| i + 1)..]
    }
}

impl FileEntry {
    pub(crate) fn new(path: PathBuf, record: FileRecord) -> (Self, Vec<StoredSymbol>) {
        let FileRecord { mtime, size, hash, symbols, .. } = record;
        (Self { path: path.into(), mtime, size, hash }, symbols)
    }

    /// Whether the entry is out of date for `found` on disk; `ignored` mirrors
    /// the hot row.
    pub(crate) fn stale_for(&self, found: &crate::filter::Found, ignored: bool) -> bool {
        self.mtime != found.mtime || self.size != found.size || ignored != found.ignored
    }
}

/// The hot fields of one file slot, packed for the query scan; no pointers.
pub(crate) struct FileRow {
    /// `rel` in [`HotFiles`]' arena.
    pub rel: Span,
    /// Byte offset of the file name inside `rel`.
    pub name_start: u32,
    /// Char offset of the file name inside `rel`.
    pub name_start_chars: u32,
    pub sym_start: u32,
    pub sym_len: u32,
    /// Union of every symbol's [`char_mask`]: a selective symbol query can skip
    /// the whole file before touching its symbol range.
    pub sym_mask: u64,
    pub rel_mask: u64,
    pub name_mask: u64,
    /// Mask of the directory part (`rel[..name_start]`), precomputed for path queries.
    pub dir_mask: u64,
    /// `rel` is pure ASCII, so nucleo can match it without a UTF-32 conversion.
    pub ascii: bool,
    /// The slot holds a file; free slots keep a row so scans line up with `IndexData::files`.
    pub live: bool,
    /// Mirrors [`FileEntry::ignored`] so file scans can skip VCS-ignored entries in [`HotFiles`].
    pub ignored: bool,
}

impl FileRow {
    #[inline]
    pub(crate) fn rel<'a>(&self, arena: &'a str) -> &'a str {
        self.rel.get(arena)
    }

    #[inline]
    pub(crate) fn name<'a>(&self, arena: &'a str) -> &'a str {
        &self.rel.get(arena)[self.name_start as usize..]
    }

    #[inline]
    pub(crate) fn dir<'a>(&self, arena: &'a str) -> &'a str {
        &self.rel.get(arena)[..self.name_start as usize]
    }
}

/// One dense row per file slot (same order and length as `IndexData::files`) plus the
/// text arena the rows point into.
#[derive(Default)]
pub(crate) struct HotFiles {
    pub rows: Vec<FileRow>,
    text: String,
    dead_text: usize,
}

impl HotFiles {
    #[inline]
    pub(crate) fn text(&self) -> &str {
        &self.text
    }

    #[inline]
    pub(crate) fn row(&self, slot: usize) -> Option<&FileRow> {
        self.rows.get(slot).filter(|row| row.live)
    }

    #[inline]
    pub(crate) fn row_of_slot(&self, slot: u32) -> Option<&FileRow> {
        self.row(slot as usize)
    }

    /// `rel` of a live slot; candidate slots always are.
    #[inline]
    pub(crate) fn rel(&self, slot: u32) -> &str {
        self.rows[slot as usize].rel(&self.text)
    }

    /// The file name of a live slot.
    #[inline]
    pub(crate) fn name(&self, slot: u32) -> &str {
        self.rows[slot as usize].name(&self.text)
    }

    fn set(&mut self, slot: u32, row: FileRow) {
        if self.rows.len() as u32 == slot {
            self.rows.push(row);
        } else {
            self.rows[slot as usize] = row;
        }
    }

    fn append(&mut self, rel: &str) -> Span {
        let span = Span::of(&self.text, rel);
        self.text.push_str(rel);
        span
    }

    /// Updates the row of an existing slot (replace) in place.
    fn update(&mut self, slot: u32, f: &NewFile, sym: (u32, u32), sym_mask: u64) {
        let idx = slot as usize;
        if self.rows[idx].rel.get(&self.text) != &*f.rel {
            self.dead_text += self.rows[idx].rel.len as usize;
            let span = self.append(&f.rel);
            self.rows[idx].rel = span;
            self.rows[idx].ascii = f.rel.is_ascii();
            self.rows[idx].dir_mask = char_mask(rel_dir(&f.rel));
        }
        let row = &mut self.rows[idx];
        row.name_start = name_start_of(&f.rel) as u32;
        row.name_start_chars = f.rel[..row.name_start as usize].chars().count() as u32;
        row.name_mask = char_mask(f.name());
        row.rel_mask = char_mask(&f.rel);
        row.sym_start = sym.0;
        row.sym_len = sym.1;
        row.sym_mask = sym_mask;
        row.live = true;
        row.ignored = f.ignored;
    }

    fn remove(&mut self, slot: u32) {
        let row = &mut self.rows[slot as usize];
        self.dead_text += row.rel.len as usize;
        row.rel = Span::NONE;
        row.sym_start = 0;
        row.sym_len = 0;
        row.sym_mask = 0;
        row.live = false;
        row.ignored = false;
    }

    fn compact(&mut self) {
        let mut text = String::with_capacity(self.text.len() - self.dead_text);
        for row in &mut self.rows {
            if !row.live {
                continue;
            }
            let rel = row.rel.get(&self.text);
            row.rel = Span::of(&text, rel);
            text.push_str(rel);
        }
        self.text = text;
        self.dead_text = 0;
    }

    fn shrink(&mut self) {
        if self.dead_text > 0 {
            self.compact();
        }
        self.rows.shrink_to_fit();
        self.text.shrink_to_fit();
    }
}

/// One folder holding indexed files, packed for the query scan.
pub(crate) struct DirRow {
    /// `rel` in [`HotDirs`]' arena, including the trailing `/`.
    pub rel: Span,
    /// Byte offset of the last path segment inside the trimmed `rel`.
    pub name_start: u32,
    pub name_mask: u64,
    /// Mask of `rel` without the trailing `/`.
    pub rel_mask: u64,
    pub path: PathBuf,
}

impl DirRow {
    #[inline]
    pub(crate) fn rel<'a>(&self, arena: &'a str) -> &'a str {
        self.rel.get(arena)
    }
}

#[derive(Default)]
pub(crate) struct HotDirs {
    pub rows: Vec<DirRow>,
    text: String,
    dead: usize,
}

impl HotDirs {
    #[inline]
    pub(crate) fn text(&self) -> &str {
        &self.text
    }

    fn push(&mut self, rel: &str, abs: &Path) -> u32 {
        let span = Span::of(&self.text, rel);
        self.text.push_str(rel);
        let trimmed = &rel[..rel.len() - 1];
        let name_start = trimmed.rfind('/').map_or(0, |i| i + 1);
        self.rows.push(DirRow {
            rel: span,
            name_start: name_start as u32,
            name_mask: char_mask(&trimmed[name_start..]),
            rel_mask: char_mask(trimmed),
            path: abs.to_owned(),
        });
        (self.rows.len() - 1) as u32
    }

    fn remove(&mut self, row: u32, dirs: &mut HashMap<Box<str>, (PathBuf, u32, u32)>) {
        let idx = row as usize;
        let last = self.rows.len() - 1;
        self.dead += self.rows[idx].rel.len as usize;
        self.rows.swap_remove(idx);
        if idx != last {
            let moved = self.rows[idx].rel.get(&self.text);
            if let Some(dir) = dirs.get_mut(moved) {
                dir.2 = idx as u32;
            }
        }
    }

    fn compact(&mut self) {
        let mut text = String::with_capacity(self.text.len() - self.dead);
        for row in &mut self.rows {
            let rel = row.rel.get(&self.text);
            row.rel = Span::of(&text, rel);
            text.push_str(rel);
        }
        self.text = text;
        self.dead = 0;
    }

    fn shrink(&mut self) {
        if self.dead > 0 {
            self.compact();
        }
        self.rows.shrink_to_fit();
        self.text.shrink_to_fit();
    }
}

/// The scan-relevant fields of one symbol: its character mask and the name in the
/// arena. Interleaved so a scan touches one cache line per candidate instead of three
/// parallel arrays.
#[derive(Clone, Copy)]
pub(crate) struct SymHead {
    pub mask: u64,
    pub name: Span,
}

/// Where each container of one file is stored. Members of a class follow each other, so the
/// previous container is compared before the map is asked.
pub(crate) struct Containers<K> {
    last: Option<(K, Span)>,
    spans: HashMap<K, Span>,
}

impl<K: Copy + Eq + Hash> Containers<K> {
    pub(crate) fn new() -> Self {
        Self { last: None, spans: HashMap::new() }
    }

    /// Forgets the previous file's containers.
    pub(crate) fn clear(&mut self) {
        self.last = None;
        self.spans.clear();
    }

    /// The span of `container`; `write` stores its text when this file does not hold it yet.
    pub(crate) fn span(&mut self, container: K, write: impl FnOnce() -> Span) -> Span {
        if let Some((last, span)) = self.last
            && last == container
        {
            return span;
        }
        let span = *self.spans.entry(container).or_insert_with(write);
        self.last = Some((container, span));
        span
    }
}

/// What only some type definitions have, kept beside the columns: a slot in every row would
/// cost more than the entries do.
#[derive(Clone, Copy)]
struct SymExtra {
    sym: u32,
    bases: Span,
    flavor: Option<TypeFlavor>,
}

/// Index-wide symbol storage: one row per symbol in parallel arrays, with names and
/// containers interned in a single arena, where the symbols of a file share the text of each
/// container. Each file points at a contiguous range.
#[derive(Default)]
pub(crate) struct SymTable {
    head: Vec<SymHead>,
    container: Vec<Span>,
    kind: Vec<SymbolKind>,
    range: Vec<Range>,
    definition: Vec<bool>,
    /// One entry for each symbol with base names (joined with `'\0'`) or a flavor, by
    /// ascending symbol number.
    extras: Vec<SymExtra>,
    text: String,
    dead_rows: usize,
}

impl SymTable {
    #[inline]
    pub(crate) fn name(&self, i: u32) -> &str {
        self.head[i as usize].name.get(&self.text)
    }

    #[inline]
    pub(crate) fn container(&self, i: u32) -> Option<&str> {
        let span = self.container[i as usize];
        (span.start != u32::MAX).then(|| span.get(&self.text))
    }

    fn extra(&self, i: u32) -> Option<&SymExtra> {
        self.extras.binary_search_by_key(&i, |e| e.sym).ok().map(|k| &self.extras[k])
    }

    /// The entries of the symbols from `start` on.
    fn extras_from(&self, start: u32) -> &[SymExtra] {
        &self.extras[self.extras.partition_point(|e| e.sym < start)..]
    }

    /// The symbol's base names joined with `'\0'`; empty when it has none.
    #[inline]
    pub(crate) fn bases(&self, i: u32) -> &str {
        self.base_names(self.extra(i))
    }

    fn base_names(&self, extra: Option<&SymExtra>) -> &str {
        match extra {
            Some(e) if e.bases != Span::NONE => e.bases.get(&self.text),
            _ => "",
        }
    }

    /// The symbols of a contiguous range, reading their extra entries in one pass.
    fn symbols(&self, start: u32, len: u32) -> impl Iterator<Item = SymRef<'_>> {
        let mut extras = self.extras_from(start).iter().peekable();
        (start..start + len).map(move |i| {
            let extra = extras.next_if(|e| e.sym == i);
            SymRef {
                name: self.name(i),
                kind: self.kind(i),
                container: self.container(i),
                range: self.range(i),
                definition: self.definition(i),
                bases: self.base_names(extra),
                flavor: extra.and_then(|e| e.flavor),
            }
        })
    }

    /// The mask + name rows of a file's contiguous symbol range.
    #[inline]
    pub(crate) fn heads(&self, start: u32, len: u32) -> &[SymHead] {
        let (start, end) = (start as usize, start as usize + len as usize);
        &self.head[start..end]
    }

    #[inline]
    pub(crate) fn kind(&self, i: u32) -> SymbolKind {
        self.kind[i as usize]
    }

    #[inline]
    pub(crate) fn range(&self, i: u32) -> Range {
        self.range[i as usize]
    }

    #[inline]
    pub(crate) fn definition(&self, i: u32) -> bool {
        self.definition[i as usize]
    }

    #[inline]
    pub(crate) fn flavor(&self, i: u32) -> Option<TypeFlavor> {
        self.extra(i).and_then(|e| e.flavor)
    }

    /// Heap bytes of each column and of the text arena, for memory measurements.
    #[cfg(feature = "bench-support")]
    pub(crate) fn column_bytes(&self) -> [(&'static str, usize); 7] {
        fn bytes<T>(column: &Vec<T>) -> usize {
            column.capacity() * size_of::<T>()
        }
        [
            ("head", bytes(&self.head)),
            ("container", bytes(&self.container)),
            ("kind", bytes(&self.kind)),
            ("range", bytes(&self.range)),
            ("definition", bytes(&self.definition)),
            ("extras", bytes(&self.extras)),
            ("text", self.text.capacity()),
        ]
    }

    fn intern(&mut self, s: &str) -> Span {
        let span = Span::of(&self.text, s);
        self.text.push_str(s);
        span
    }

    /// Records the extra fields of the symbol about to be pushed, if it has any.
    fn push_extra(&mut self, bases: Span, flavor: Option<TypeFlavor>) {
        if bases != Span::NONE || flavor.is_some() {
            self.extras.push(SymExtra { sym: self.head.len() as u32, bases, flavor });
        }
    }

    /// Appends a file's symbols; they stay contiguous. Returns the start index
    /// and the union of their masks.
    fn push(&mut self, symbols: &[StoredSymbol]) -> (u32, u64) {
        let start = self.head.len() as u32;
        let mut agg_mask = 0u64;
        let mut containers = Containers::new();
        for s in symbols {
            let mask = char_mask(&s.name);
            agg_mask |= mask;
            let name = self.intern(&s.name);
            let container = match &s.container {
                Some(c) => containers.span(c.as_str(), || self.intern(c)),
                None => Span::NONE,
            };
            let bases = if s.bases.is_empty() { Span::NONE } else { self.intern(&s.bases.join("\0")) };
            self.push_extra(bases, s.flavor);
            self.head.push(SymHead { mask, name });
            self.container.push(container);
            self.kind.push(s.kind);
            self.range.push(s.range);
            self.definition.push(s.definition);
        }
        (start, agg_mask)
    }

    /// Appends a symbol whose strings are already in the arena; returns its mask.
    fn push_spans(&mut self, s: SpanSymbol) -> u64 {
        let mask = char_mask(s.name.get(&self.text));
        self.push_extra(s.bases, s.flavor);
        self.head.push(SymHead { mask, name: s.name });
        self.container.push(s.container);
        self.kind.push(s.kind);
        self.range.push(s.range);
        self.definition.push(s.definition);
        mask
    }

    /// Whether `symbols` would flatten to exactly the range at `start`.
    fn same(&self, start: u32, len: u32, symbols: &[StoredSymbol]) -> bool {
        len as usize == symbols.len()
            && self.symbols(start, len).zip(symbols).all(|(old, s)| {
                old.name == s.name
                    && old.container == s.container.as_deref()
                    && old.kind == s.kind
                    && old.range == s.range
                    && old.definition == s.definition
                    && old.flavor == s.flavor
                    && old.bases.split('\0').filter(|b| !b.is_empty()).eq(s.bases.iter().map(String::as_str))
            })
    }

    fn free(&mut self, _start: u32, len: u32) {
        self.dead_rows += len as usize;
    }

    /// Builds a compacted copy of the live symbol rows alongside each file slot's new
    /// `sym_start` without mutating `self`, so callers can run the copy under a read lock
    /// and swap the result in under a brief write lock.
    fn build_compacted(&self, rows: &[FileRow], shrink: bool) -> (Self, Vec<u32>) {
        let live_count = self.head.len() - self.dead_rows;
        let text_cap = if self.head.is_empty() {
            0
        } else if shrink {
            ((self.text.len() as u128 * live_count as u128) / self.head.len() as u128) as usize
        } else {
            self.text.len()
        };
        let extras_cap = if self.head.is_empty() {
            0
        } else {
            ((self.extras.len() as u128 * live_count as u128) / self.head.len() as u128) as usize
        };
        let mut text = String::with_capacity(text_cap);
        let mut head = Vec::with_capacity(live_count);
        let mut container = Vec::with_capacity(live_count);
        let mut kind = Vec::with_capacity(live_count);
        let mut range = Vec::with_capacity(live_count);
        let mut definition = Vec::with_capacity(live_count);
        let mut extras = Vec::with_capacity(extras_cap);
        let mut starts = Vec::with_capacity(rows.len());
        let mut live = 0u32;
        // The containers of the file being copied: old span to new.
        let mut containers = Containers::new();
        for row in rows {
            if !row.live {
                starts.push(0);
                continue;
            }
            let (start, end) = (row.sym_start, row.sym_start + row.sym_len);
            starts.push(live);
            containers.clear();
            // Per file: a replaced file's rows lie after those of later slots.
            let mut file_extras = self.extras_from(start).iter().peekable();
            for i in start..end {
                let name_span = self.head[i as usize].name;
                let name = name_span.get(&self.text);
                head.push(SymHead { mask: self.head[i as usize].mask, name: Span::of(&text, name) });
                text.push_str(name);
                let container_span = self.container[i as usize];
                if container_span.start == u32::MAX {
                    container.push(Span::NONE);
                } else {
                    container.push(containers.span(container_span, || {
                        let c = container_span.get(&self.text);
                        let span = Span::of(&text, c);
                        text.push_str(c);
                        span
                    }));
                }
                kind.push(self.kind[i as usize]);
                range.push(self.range[i as usize]);
                definition.push(self.definition[i as usize]);
                if let Some(&extra) = file_extras.next_if(|e| e.sym == i) {
                    let bases = if extra.bases == Span::NONE {
                        Span::NONE
                    } else {
                        let b = extra.bases.get(&self.text);
                        let span = Span::of(&text, b);
                        text.push_str(b);
                        span
                    };
                    extras.push(SymExtra { sym: live, bases, ..extra });
                }
                live += 1;
            }
        }
        let mut compacted = Self { head, container, kind, range, definition, extras, text, dead_rows: 0 };
        if shrink {
            compacted.shrink();
        }
        (compacted, starts)
    }

    /// Rewrites the live rows in file order, reclaiming the space of replaced files.
    /// `files` entries keep their range in sync; queries read rows, but persistence
    /// and `FileEntry` accessors go through the entry.
    fn compact(&mut self, rows: &mut [FileRow]) {
        let (compacted, starts) = self.build_compacted(rows, false);
        *self = compacted;
        apply_sym_starts(rows, &starts);
    }

    fn shrink(&mut self) {
        self.head.shrink_to_fit();
        self.container.shrink_to_fit();
        self.kind.shrink_to_fit();
        self.range.shrink_to_fit();
        self.definition.shrink_to_fit();
        self.extras.shrink_to_fit();
        self.text.shrink_to_fit();
    }
}

fn apply_sym_starts(rows: &mut [FileRow], starts: &[u32]) {
    for (start, row) in starts.iter().zip(rows.iter_mut()) {
        row.sym_start = *start;
    }
}

/// Pre-built compacted symbol table ready to install if [`IndexData::mutation_gen`] still matches.
pub(crate) struct CompactedSyms {
    syms: SymTable,
    starts: Vec<u32>,
}

#[derive(Default)]
pub(crate) struct IndexData {
    pub files: Vec<Option<FileEntry>>,
    by_path: HashMap<Arc<Path>, u32>,
    /// Exact UTF-8 basename → live file slots, kept in sync by `insert`/`remove`/`load_bulk`
    /// so basename queries (`SKILL.md`, `files_named`, `files_with_names`) run in O(matches).
    by_name: NameTable,
    /// Every folder holding an indexed file at any depth, keyed by its `rel` with a
    /// trailing `/`: its absolute path, the number of files below it, and its row in
    /// [`HotDirs`].
    pub dirs: HashMap<Box<str>, (PathBuf, u32, u32)>,
    /// Compact query-time view of `files`, kept in sync by `insert`/`remove`.
    pub hot: HotFiles,
    /// Compact query-time view of `dirs`, kept in sync by `insert`/`remove`.
    pub dirs_hot: HotDirs,
    /// Flattened symbols of every file, kept in sync by `insert`/`remove`.
    pub syms: SymTable,
    free: Vec<u32>,
    pub file_count: u32,
    pub symbol_count: u32,
    /// Files left out because a text arena had no room for them: the index is incomplete.
    pub skipped: u32,
    /// Bumped whenever file slots or symbol ranges mutate, so off-write-lock symbol
    /// compaction only swaps in its pre-built table when nothing changed meanwhile.
    mutation_gen: u64,
    /// Full passes over `by_path` made to remove folders.
    #[cfg(test)]
    key_scans: std::sync::atomic::AtomicUsize,
}

impl IndexData {
    #[cfg(test)]
    pub(crate) fn key_scans(&self) -> usize {
        self.key_scans.load(std::sync::atomic::Ordering::Relaxed)
    }

    #[cfg(test)]
    pub(crate) fn reset_key_scans(&self) {
        self.key_scans.store(0, std::sync::atomic::Ordering::Relaxed);
    }

    pub(crate) fn rel_of(&self, slot: u32) -> &str {
        self.hot.rows[slot as usize].rel(&self.hot.text)
    }

    pub(crate) fn name_of(&self, slot: u32) -> &str {
        rel_name(self.rel_of(slot))
    }

    pub(crate) fn dir_of(&self, slot: u32) -> &str {
        rel_dir(self.rel_of(slot))
    }

    /// VCS-ignored flag of a live slot; dead rows keep `false`.
    pub(crate) fn ignored_of(&self, slot: u32) -> bool {
        self.hot.rows[slot as usize].ignored
    }

    /// Every live file with its slot and hot row, in slot order.
    pub(crate) fn live(&self) -> impl Iterator<Item = (u32, &FileEntry, &FileRow)> + '_ {
        self.files.iter().enumerate().filter_map(move |(slot, f)| {
            let f = f.as_ref()?;
            let row = self.hot.rows.get(slot)?;
            row.live.then_some((slot as u32, f, row))
        })
    }

    pub(crate) fn get(&self, path: &Path) -> Option<&FileEntry> {
        self.by_path.get(path).and_then(|&i| self.files[i as usize].as_ref())
    }

    pub(crate) fn slot(&self, path: &Path) -> Option<u32> {
        self.by_path.get(path).copied()
    }

    pub(crate) fn slots_named(&self, name: &str) -> &[u32] {
        self.by_name.slots(name, &self.hot)
    }

    /// Reserves the flat tables for a bulk warm-start hydration.
    pub(crate) fn reserve(&mut self, files: usize, symbols: usize, dirs: usize) {
        self.files.reserve(files);
        self.by_path.reserve(files);
        self.dirs.reserve(dirs);
        self.hot.rows.reserve(files);
        self.dirs_hot.rows.reserve(dirs);
        self.syms.head.reserve(symbols);
        self.syms.container.reserve(symbols);
        self.syms.kind.reserve(symbols);
        self.syms.range.reserve(symbols);
        self.syms.definition.reserve(symbols);
    }

    /// Hydrates a validated warm-start snapshot in one pass, without per-file
    /// duplicate checks, ancestor walks or compaction checks.
    ///
    /// `text` becomes the symbol arena as it is, so no name is copied or allocated:
    /// each entry comes with the numbers of its symbols, and `symbol` gives the spans
    /// of one of them in `text`.
    pub(crate) fn load_bulk(
        &mut self,
        entries: Vec<(NewFile, IndexRange<usize>)>,
        text: String,
        symbol: impl Fn(usize, &str) -> SpanSymbol,
        dirs: Vec<(Box<str>, PathBuf, u32)>,
    ) {
        self.files = Vec::with_capacity(entries.len());
        self.by_path = HashMap::with_capacity(entries.len());
        self.by_name = NameTable::default();
        self.hot = HotFiles::default();
        self.dirs_hot = HotDirs::default();
        self.syms = SymTable { text, ..Default::default() };
        self.dirs = HashMap::with_capacity(dirs.len());
        let symbols: usize = entries.iter().map(|(_, symbols)| symbols.len()).sum();
        self.reserve(entries.len(), symbols, dirs.len());
        self.hot.text.reserve(entries.iter().map(|(f, _)| f.rel.len()).sum());
        self.symbol_count = 0;
        for (slot, (f, symbols)) in entries.into_iter().enumerate() {
            let sym_start = self.syms.head.len() as u32;
            let sym_len = symbols.len() as u32;
            let sym_mask = symbols.fold(0, |mask, i| {
                let symbol = symbol(i, &self.syms.text);
                mask | self.syms.push_spans(symbol)
            });
            self.symbol_count += sym_len;
            let name_start = name_start_of(&f.rel) as u32;
            let rel = self.hot.append(&f.rel);
            self.hot.set(
                slot as u32,
                FileRow {
                    rel,
                    name_start,
                    name_start_chars: f.rel[..name_start as usize].chars().count() as u32,
                    sym_start,
                    sym_len,
                    sym_mask,
                    rel_mask: char_mask(&f.rel),
                    name_mask: char_mask(f.name()),
                    dir_mask: char_mask(rel_dir(&f.rel)),
                    ascii: f.rel.is_ascii(),
                    live: true,
                    ignored: f.ignored,
                },
            );
            self.by_path.insert(f.entry.path.clone(), slot as u32);
            self.by_name.add(slot as u32, &self.hot);
            self.files.push(Some(f.entry));
        }
        self.file_count = self.files.len() as u32;
        for (rel, path, count) in dirs {
            let row = self.dirs_hot.push(&rel, &path);
            self.dirs.insert(rel, (path, count, row));
        }
        self.free.clear();
        self.mutation_gen = self.mutation_gen.wrapping_add(1);
    }

    /// The persisted form of a file, rebuilt from [`IndexData::syms`].
    pub(crate) fn record(&self, slot: u32) -> FileRecord {
        let e = self.files[slot as usize].as_ref().expect("indexed slots are live");
        FileRecord {
            mtime: e.mtime,
            size: e.size,
            hash: e.hash,
            symbols: self
                .symbols_of(slot)
                .map(|s| StoredSymbol {
                    name: s.name.to_owned(),
                    kind: s.kind,
                    container: s.container.map(str::to_owned),
                    range: s.range,
                    definition: s.definition,
                    bases: s.bases.split('\0').filter(|b| !b.is_empty()).map(str::to_owned).collect(),
                    flavor: s.flavor,
                })
                .collect(),
            ignored: self.hot.rows[slot as usize].ignored,
        }
    }

    /// Refreshes on-disk metadata of an unchanged-content file in place without
    /// rebuilding its persisted [`FileRecord`] under the write lock.
    pub(crate) fn refresh_metadata_in_place(&mut self, path: &Path, mtime: u64, size: u64, ignored: bool) -> bool {
        let Some(&slot) = self.by_path.get(path) else { return false };
        let Some(e) = self.files[slot as usize].as_mut() else { return false };
        e.mtime = mtime;
        e.size = size;
        self.hot.rows[slot as usize].ignored = ignored;
        true
    }

    /// The symbols of one file, in declaration order.
    pub(crate) fn symbols_of(&self, slot: u32) -> impl Iterator<Item = SymRef<'_>> + '_ {
        let (start, len) = {
            let row = &self.hot.rows[slot as usize];
            (row.sym_start, row.sym_len)
        };
        self.syms.symbols(start, len)
    }

    /// Adds or replaces a file. A file whose text doesn't fit an arena is left out, along
    /// with its previous version, and counted in `skipped`.
    pub(crate) fn insert(&mut self, f: NewFile, symbols: Vec<StoredSymbol>) {
        self.insert_without_compact(f, symbols);
        self.compact_if_needed();
    }

    /// Like [`Self::insert`], deferring opportunistic arena compaction until the end of a
    /// bulk batch (arena-limit safety compaction inside `make_room` still runs immediately).
    pub(crate) fn insert_without_compact(&mut self, f: NewFile, symbols: Vec<StoredSymbol>) {
        if !self.make_room(&f, &symbols) {
            // The old version's text is reclaimable once it is gone.
            let replaced = self.remove_without_compact(&f.entry.path).is_some();
            if !replaced || !self.make_room(&f, &symbols) {
                if self.skipped == 0 {
                    tracing::warn!(
                        "index text storage is full; leaving out {} and any further file that doesn't fit",
                        f.entry.path.display()
                    );
                } else {
                    tracing::debug!("index text storage is full; leaving out {}", f.entry.path.display());
                }
                self.skipped += 1;
                return;
            }
        }
        self.insert_fitting(f, symbols);
    }

    /// Whether `entry` fits every text arena, compacting the ones that hold dead text
    /// and would otherwise overflow.
    fn make_room(&mut self, f: &NewFile, symbols: &[StoredSymbol]) -> bool {
        let old_rel = self.slot(&f.entry.path).map(|slot| self.hot.rows[slot as usize].rel(&self.hot.text));
        let file_text = match old_rel {
            Some(old) if old == &*f.rel => 0,
            _ => f.rel.len(),
        };
        let symbol_text = match self
            .slot(&f.entry.path)
            .map(|slot| (self.hot.rows[slot as usize].sym_start, self.hot.rows[slot as usize].sym_len))
        {
            Some((start, len)) if self.syms.same(start, len, symbols) => 0,
            _ => symbols.iter().map(symbol_text_len).sum(),
        };
        let dir_text = if old_rel.is_some() {
            0
        } else {
            ancestors(&f.rel, &f.entry.path)
                .filter(|(rel, _)| !self.dirs.contains_key(*rel))
                .map(|(rel, _)| rel.len())
                .sum()
        };
        if !fits(&self.hot.text, file_text) && self.hot.dead_text > 0 {
            self.hot.compact();
        }
        if !fits(&self.syms.text, symbol_text) && self.syms.dead_rows > 0 {
            self.syms.compact(&mut self.hot.rows);
            self.mutation_gen = self.mutation_gen.wrapping_add(1);
        }
        if !fits(&self.dirs_hot.text, dir_text) && self.dirs_hot.dead > 0 {
            self.dirs_hot.compact();
        }
        fits(&self.hot.text, file_text) && fits(&self.syms.text, symbol_text) && fits(&self.dirs_hot.text, dir_text)
    }

    fn insert_fitting(&mut self, f: NewFile, symbols: Vec<StoredSymbol>) {
        let sym_len = symbols.len() as u32;
        if let Some(&slot) = self.by_path.get(&f.entry.path) {
            let old_row = &self.hot.rows[slot as usize];
            let old_len = old_row.sym_len;
            // Rescans and saves that re-parse to the same symbols reuse the range; a
            // same-path replacement then costs nothing in the symbol table.
            let (sym_start, sym_mask) = if self.syms.same(old_row.sym_start, old_len, &symbols) {
                (old_row.sym_start, old_row.sym_mask)
            } else {
                self.syms.free(old_row.sym_start, old_len);
                self.syms.push(&symbols)
            };
            let renamed = old_row.name(&self.hot.text) != f.name();
            self.symbol_count = self.symbol_count - old_len + sym_len;
            if renamed {
                self.by_name.remove(slot, &self.hot);
            }
            self.hot.update(slot, &f, (sym_start, sym_len), sym_mask);
            if renamed {
                self.by_name.add(slot, &self.hot);
            }
            self.files[slot as usize] = Some(f.entry);
            self.mutation_gen = self.mutation_gen.wrapping_add(1);
            return;
        }
        let (sym_start, sym_mask) = self.syms.push(&symbols);
        let slot = match self.free.pop() {
            Some(slot) => slot,
            None => {
                self.files.push(None);
                (self.files.len() - 1) as u32
            }
        };
        let path = f.entry.path.clone();
        let name_start = name_start_of(&f.rel) as u32;
        let rel = self.hot.append(&f.rel);
        self.hot.set(
            slot,
            FileRow {
                rel,
                name_start,
                name_start_chars: f.rel[..name_start as usize].chars().count() as u32,
                sym_start,
                sym_len,
                sym_mask,
                rel_mask: char_mask(&f.rel),
                name_mask: char_mask(f.name()),
                dir_mask: char_mask(rel_dir(&f.rel)),
                ascii: f.rel.is_ascii(),
                live: true,
                ignored: f.ignored,
            },
        );
        self.by_name.add(slot, &self.hot);
        self.files[slot as usize] = Some(f.entry);
        if let Some(e) = &self.files[slot as usize] {
            for (rel, abs) in ancestors(self.hot.rows[slot as usize].rel(&self.hot.text), &e.path) {
                if let Some(dir) = self.dirs.get_mut(rel) {
                    dir.1 += 1;
                } else {
                    let row = self.dirs_hot.push(rel, abs);
                    self.dirs.insert(rel.into(), (abs.to_owned(), 1, row));
                }
            }
        }
        self.by_path.insert(path, slot);
        self.file_count += 1;
        self.symbol_count += sym_len;
        self.mutation_gen = self.mutation_gen.wrapping_add(1);
    }

    pub(crate) fn remove(&mut self, path: &Path) -> Option<FileEntry> {
        let old = self.remove_without_compact(path)?;
        self.compact_if_needed();
        Some(old)
    }

    /// Removes `path` without triggering opportunistic full-table compaction mid-batch.
    pub(crate) fn remove_without_compact(&mut self, path: &Path) -> Option<FileEntry> {
        let slot = self.by_path.remove(path)?;
        let old = self.files[slot as usize].take()?;
        let rel = self.hot.rows[slot as usize].rel(&self.hot.text).to_owned();
        let (sym_start, sym_len) = {
            let row = &self.hot.rows[slot as usize];
            (row.sym_start, row.sym_len)
        };
        self.by_name.remove(slot, &self.hot);
        self.free.push(slot);
        self.hot.remove(slot);
        self.syms.free(sym_start, sym_len);
        for (rel, _) in ancestors(&rel, &old.path) {
            let Some(dir) = self.dirs.get_mut(rel) else { continue };
            dir.1 -= 1;
            if dir.1 > 0 {
                continue;
            }
            let Some((_, _, row)) = self.dirs.remove(rel) else { continue };
            self.dirs_hot.remove(row, &mut self.dirs);
        }
        self.file_count -= 1;
        self.symbol_count -= sym_len;
        self.mutation_gen = self.mutation_gen.wrapping_add(1);
        Some(old)
    }

    /// Collects every indexed file at or below any of `dirs` in a single read-only
    /// pass over `by_path`, so callers can remove them in small write slices.
    pub(crate) fn paths_in_trees(&self, dirs: &HashSet<PathBuf>) -> Vec<PathBuf> {
        #[cfg(test)]
        {
            self.key_scans.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
        // An atomic save often removes just one temporary path. Compare components
        // once per file instead of hashing every ancestor up to the filesystem root.
        if dirs.len() == 1 {
            let dir = dirs.iter().next().unwrap();
            self.by_path.keys().filter(|p| p.starts_with(dir)).map(|p| p.to_path_buf()).collect()
        } else {
            let shortest = shortest_len(dirs);
            self.by_path
                .keys()
                .filter(|p| ancestors_within(p, shortest).any(|a| dirs.contains(a)))
                .map(|p| p.to_path_buf())
                .collect()
        }
    }

    /// Removes every file at or below any of `dirs` in a single pass over the
    /// indexed paths; returns their paths.
    #[cfg(test)]
    pub(crate) fn remove_trees(&mut self, dirs: &HashSet<PathBuf>) -> Vec<PathBuf> {
        self.paths_in_trees(dirs).into_iter().filter(|p| self.remove(p).is_some()).collect()
    }

    /// Collects, in a single read-only pass over `by_path`, every indexed file below one of
    /// `dirs` that `stale` accepts given its nearest such folder.
    pub(crate) fn stale_paths_below(
        &self,
        dirs: &HashMap<&Path, u32>,
        stale: impl Fn(&Path, &Path) -> bool,
    ) -> Vec<PathBuf> {
        #[cfg(test)]
        {
            self.key_scans.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
        let shortest = shortest_len(dirs.keys());
        self.by_path
            .keys()
            .filter(|p| {
                ancestors_within(p, shortest).skip(1).find(|a| dirs.contains_key(a)).is_some_and(|dir| stale(p, dir))
            })
            .map(|p| p.to_path_buf())
            .collect()
    }

    #[cfg(feature = "bench-support")]
    pub(crate) fn compact_symbols(&mut self) {
        self.syms.compact(&mut self.hot.rows);
    }

    /// Whether the symbol table should be compacted (`threshold`: only once dead rows dominate;
    /// otherwise whenever any dead rows exist).
    pub(crate) fn syms_need_compact(&self, threshold: bool) -> bool {
        if threshold {
            self.syms.dead_rows > 4096 && self.syms.dead_rows * 2 > self.syms.head.len()
        } else {
            self.syms.dead_rows > 0
        }
    }

    /// Builds a compacted symbol table under a read lock together with the `mutation_gen`
    /// it was built from.
    pub(crate) fn build_compacted_syms(&self, shrink: bool) -> (u64, CompactedSyms) {
        let (syms, starts) = self.syms.build_compacted(&self.hot.rows, shrink);
        (self.mutation_gen, CompactedSyms { syms, starts })
    }

    /// Installs a pre-built compacted symbol table when `mutation_gen` still matches, returning
    /// the replaced table so the caller can drop it outside the write lock (on mismatch, leaves
    /// `compacted` untouched for the caller to drop outside the write lock).
    pub(crate) fn install_compacted_syms(
        &mut self,
        expected_gen: u64,
        compacted: &mut Option<CompactedSyms>,
    ) -> Option<SymTable> {
        if self.mutation_gen != expected_gen {
            return None;
        }
        let CompactedSyms { syms, starts } = compacted.take()?;
        let old = std::mem::replace(&mut self.syms, syms);
        apply_sym_starts(&mut self.hot.rows, &starts);
        self.mutation_gen = self.mutation_gen.wrapping_add(1);
        Some(old)
    }

    /// Whether `hot` or `dirs_hot` should be compacted because dead bytes dominate.
    pub(crate) fn text_arenas_need_compact(&self) -> bool {
        (self.hot.dead_text > 1 << 16 && self.hot.dead_text * 2 > self.hot.text.len())
            || (self.dirs_hot.dead > 1 << 16 && self.dirs_hot.dead * 2 > self.dirs_hot.text.len())
    }

    /// Compacts `hot` and `dirs_hot` when dead bytes dominate them.
    pub(crate) fn compact_text_arenas_if_needed(&mut self) {
        if self.hot.dead_text > 1 << 16 && self.hot.dead_text * 2 > self.hot.text.len() {
            self.hot.compact();
        }
        if self.dirs_hot.dead > 1 << 16 && self.dirs_hot.dead * 2 > self.dirs_hot.text.len() {
            self.dirs_hot.compact();
        }
    }

    /// Reclaims the space of replaced/removed files once it dominates a table.
    fn compact_if_needed(&mut self) {
        self.compact_text_arenas_if_needed();
        if self.syms_need_compact(true) {
            self.syms.compact(&mut self.hot.rows);
            self.mutation_gen = self.mutation_gen.wrapping_add(1);
        }
    }

    pub(crate) fn shrink_file_slots(&mut self) {
        let before = self.files.len();
        while matches!(self.files.last(), Some(None)) {
            self.files.pop();
        }
        let len = self.files.len() as u32;
        self.free.retain(|&s| s < len);
        self.files.shrink_to_fit();
        self.hot.rows.truncate(self.files.len());
        self.free.shrink_to_fit();
        if self.files.len() != before {
            self.mutation_gen = self.mutation_gen.wrapping_add(1);
        }
    }

    pub(crate) fn shrink_hot_files(&mut self) {
        self.hot.shrink();
    }

    pub(crate) fn shrink_dirs(&mut self) {
        self.dirs_hot.shrink();
        self.dirs.shrink_to_fit();
    }

    pub(crate) fn compact_syms_if_dead(&mut self) {
        if self.syms.dead_rows > 0 {
            self.syms.compact(&mut self.hot.rows);
            self.mutation_gen = self.mutation_gen.wrapping_add(1);
        }
    }

    pub(crate) fn shrink_syms(&mut self) {
        self.syms.shrink();
    }

    pub(crate) fn shrink_by_path(&mut self) {
        self.by_path.shrink_to_fit();
    }

    pub(crate) fn shrink_by_name(&mut self) {
        self.by_name.shrink();
    }

    /// Releases spare capacity (after large deletions).
    pub(crate) fn shrink(&mut self) {
        self.shrink_file_slots();
        self.shrink_hot_files();
        self.shrink_dirs();
        self.compact_syms_if_dead();
        self.shrink_syms();
        self.shrink_by_path();
        self.shrink_by_name();
    }

    pub(crate) fn paths(&self) -> impl Iterator<Item = &Path> {
        self.by_path.keys().map(Arc::as_ref)
    }
}

/// The length of the shortest of `dirs`, without trailing separators.
pub(crate) fn shortest_len<P: AsRef<Path>>(dirs: impl IntoIterator<Item = P>) -> usize {
    dirs.into_iter().map(|dir| dir.as_ref().components().as_path().as_os_str().len()).min().unwrap_or(0)
}

/// `path` and those of its ancestors that can be one of the folders `shortest` was taken from.
/// Looking the others up, to the file system root, hashes each of them for every indexed file.
pub(crate) fn ancestors_within(path: &Path, shortest: usize) -> impl Iterator<Item = &Path> {
    path.ancestors().take_while(move |a| a.as_os_str().len() >= shortest)
}

/// Whether `extra` more bytes keep `arena` below [`arena_limit`].
fn fits(arena: &str, extra: usize) -> bool {
    arena.len().saturating_add(extra) < arena_limit()
}

/// The most bytes [`SymTable::push`] interns for `s`: its container may already be there.
fn symbol_text_len(s: &StoredSymbol) -> usize {
    let bases = s.bases.iter().map(String::len).sum::<usize>() + s.bases.len().saturating_sub(1);
    s.name.len() + s.container.as_ref().map_or(0, String::len) + bases
}

fn name_start_of(rel: &str) -> usize {
    rel.rfind('/').map_or(0, |i| i + 1)
}

fn rel_name(rel: &str) -> &str {
    &rel[name_start_of(rel)..]
}

fn rel_dir(rel: &str) -> &str {
    &rel[..name_start_of(rel)]
}

/// The folders holding the file `rel` at `path` (`rel` with a trailing `/`, absolute path), innermost first.
fn ancestors<'a>(rel: &'a str, path: &'a Path) -> impl Iterator<Item = (&'a str, &'a Path)> {
    let mut rel = rel_dir(rel);
    let mut abs = path.parent();
    std::iter::from_fn(move || {
        let path = abs.filter(|_| !rel.is_empty())?;
        let here = rel;
        rel = rel[..rel.len() - 1].rfind('/').map_or("", |i| &rel[..=i]);
        abs = path.parent();
        Some((here, path))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(path: &str, symbols: usize) -> (NewFile, Vec<StoredSymbol>) {
        let record = FileRecord {
            symbols: (0..symbols)
                .map(|i| StoredSymbol {
                    name: format!("s{i}"),
                    kind: SymbolKind::Function,
                    container: None,
                    range: Range::default(),
                    definition: true,
                    bases: Vec::new(),
                    flavor: None,
                })
                .collect(),
            ..Default::default()
        };
        NewFile::new(PathBuf::from("/r").join(path), path.to_owned(), record)
    }

    fn path_set(paths: &[&str]) -> HashSet<PathBuf> {
        paths.iter().map(PathBuf::from).collect()
    }

    fn insert(d: &mut IndexData, path: &str, symbols: usize) {
        let (e, s) = entry(path, symbols);
        d.insert(e, s);
    }

    /// The compact tables must always mirror the entries they were derived from.
    fn assert_consistent(d: &IndexData) {
        assert_eq!(d.hot.rows.len(), d.files.len(), "one hot row per slot");
        assert_eq!(d.hot.rows.iter().filter(|r| r.live).count(), d.file_count as usize, "live rows are files");
        for (slot, e) in d.files.iter().enumerate() {
            let Some(e) = e else {
                assert!(d.hot.row(slot).is_none(), "free slot {slot} has no row");
                continue;
            };
            let row = d.hot.row(slot).unwrap_or_else(|| panic!("slot {slot} has a row"));
            let slot = slot as u32;
            let rel = d.rel_of(slot);
            assert!(e.path.ends_with(rel), "{rel} is the end of {}", e.path.display());
            assert_eq!(row.name(d.hot.text()), d.name_of(slot));
            assert_eq!(row.dir(d.hot.text()), d.dir_of(slot));
            assert_eq!(row.name_mask, char_mask(d.name_of(slot)));
            assert_eq!(row.rel_mask, char_mask(rel));
            assert_eq!(row.dir_mask, char_mask(d.dir_of(slot)));
            assert_eq!(row.ascii, rel.is_ascii());
            assert_eq!(row.ignored, d.ignored_of(slot));
            assert_eq!(row.sym_start, d.hot.rows[slot as usize].sym_start);
            assert_eq!(row.sym_len, d.hot.rows[slot as usize].sym_len);
            assert_eq!(row.sym_mask, d.symbols_of(slot).fold(0u64, |m, s| m | char_mask(s.name)));
            assert_eq!(d.syms.head.len(), d.syms.container.len());
            assert_eq!(d.syms.head.len(), d.syms.kind.len());
            assert_eq!(d.syms.head.len(), d.syms.range.len());
            assert!(row.sym_len == 0 || (row.sym_start as usize) < d.syms.head.len());
            assert!(row.sym_start + row.sym_len <= d.syms.head.len() as u32);
        }
        for (rel, (path, count, row)) in &d.dirs {
            let row = &d.dirs_hot.rows[*row as usize];
            assert_eq!(row.rel(d.dirs_hot.text()), &**rel);
            assert_eq!(&row.path, path);
            assert!(*count > 0);
            let trimmed = &rel[..rel.len() - 1];
            let name = &trimmed[row.name_start as usize..];
            assert_eq!(row.name_mask, char_mask(name));
            assert_eq!(row.rel_mask, char_mask(trimmed));
        }
        assert_eq!(d.dirs.len(), d.dirs_hot.rows.len());
        assert_eq!(d.symbol_count, d.hot.rows.iter().filter(|r| r.live).map(|r| r.sym_len).sum::<u32>());
        let mut expected_by_name: HashMap<&str, Vec<u32>> = HashMap::new();
        for (slot, e) in d.files.iter().enumerate() {
            if e.is_some() {
                expected_by_name.entry(d.name_of(slot as u32)).or_default().push(slot as u32);
            }
        }
        assert_eq!(d.by_name.len(), expected_by_name.len(), "by_name keys match live files");
        let shared = expected_by_name.values().filter(|slots| slots.len() > 1).count();
        assert_eq!(d.by_name.lists(), shared, "only a name of several files holds a list");
        for (name, mut want) in expected_by_name {
            let mut got = d.slots_named(name).to_vec();
            want.sort();
            got.sort();
            assert_eq!(got, want, "by_name slots for {name}");
        }
    }

    #[test]
    fn bulk_load_matches_incremental_insert() {
        let mut incremental = IndexData::default();
        insert(&mut incremental, "a/b.rs", 2);
        insert(&mut incremental, "c.rs", 1);
        assert_consistent(&incremental);

        let mut bulk = IndexData::default();
        let span = |start, len| Span { start, len };
        let names = [span(0, 2), span(2, 2), span(4, 2)];
        bulk.load_bulk(
            vec![(entry("a/b.rs", 0).0, 0..2), (entry("c.rs", 0).0, 2..3)],
            "s0s1s0".to_owned(),
            |i, _| SpanSymbol {
                name: names[i],
                container: Span::NONE,
                bases: Span::NONE,
                kind: SymbolKind::Function,
                range: Range::default(),
                definition: true,
                flavor: None,
            },
            vec![("a/".into(), PathBuf::from("/r/a"), 1)],
        );
        assert_consistent(&bulk);
        let record = |d: &IndexData| -> Vec<String> {
            ["/r/a/b.rs", "/r/c.rs"].iter().map(|p| format!("{:?}", d.record(d.slot(Path::new(p)).unwrap()))).collect()
        };
        assert_eq!(record(&bulk), record(&incremental));
        assert_eq!((bulk.file_count, bulk.symbol_count), (2, 3));
        assert_eq!(bulk.hot.text(), incremental.hot.text());
        assert_eq!(bulk.files.len(), incremental.files.len());
        assert_eq!(bulk.slot(Path::new("/r/a/b.rs")), incremental.slot(Path::new("/r/a/b.rs")));
        assert_eq!(bulk.slots_named("b.rs"), incremental.slots_named("b.rs"));
        assert_eq!(bulk.dirs["a/"].1, 1);
    }

    #[test]
    fn slots_named_finds_duplicates_and_clears_removed_entries() {
        let mut d = IndexData::default();
        insert(&mut d, "pkg-a/SKILL.md", 0);
        insert(&mut d, "pkg-b/SKILL.md", 0);
        insert(&mut d, "pkg-a/README.md", 0);
        assert_eq!(d.slots_named("SKILL.md").len(), 2);
        assert_eq!(d.slots_named("README.md").len(), 1);
        assert!(d.slots_named("missing.md").is_empty());

        d.remove(Path::new("/r/pkg-a/SKILL.md"));
        assert_eq!(d.slots_named("SKILL.md").len(), 1);
        assert_consistent(&d);

        d.remove(Path::new("/r/pkg-b/SKILL.md"));
        assert!(d.slots_named("SKILL.md").is_empty());
        assert_consistent(&d);
    }

    #[test]
    fn files_of_one_name_keep_the_order_removals_leave() {
        let mut d = IndexData::default();
        for path in ["a/x.rs", "b/x.rs", "c/x.rs"] {
            insert(&mut d, path, 0);
        }
        assert_eq!(d.slots_named("x.rs"), [0, 1, 2]);
        assert!(d.remove(Path::new("/r/a/x.rs")).is_some());
        assert_eq!(d.slots_named("x.rs"), [2, 1]);
        assert!(d.remove(Path::new("/r/c/x.rs")).is_some());
        assert_eq!(d.slots_named("x.rs"), [1]);
        insert(&mut d, "d/x.rs", 0);
        assert_eq!(d.slots_named("x.rs"), [1, 2]);
        assert_consistent(&d);
    }

    #[test]
    fn a_file_replaced_under_another_name_moves_in_the_name_table() {
        let mut d = IndexData::default();
        insert(&mut d, "a/x.rs", 0);
        insert(&mut d, "b/x.rs", 0);
        let path = PathBuf::from("/r/a/x.rs");
        let (e, s) = NewFile::new(path.clone(), "a/y.rs".to_owned(), FileRecord::default());
        d.insert(e, s);
        assert_eq!(d.slots_named("x.rs"), [1]);
        assert_eq!(d.slots_named("y.rs"), [0]);
        assert_eq!(d.by_name.len(), 2);
        assert!(d.remove(&path).is_some());
        assert!(d.slots_named("y.rs").is_empty());
        assert_consistent(&d);
    }

    #[test]
    fn every_name_resolves_after_the_file_arena_compacts() {
        let mut d = IndexData::default();
        for path in ["a/x.rs", "a/only.rs", "b/x.rs", "b/other.rs", "c/é.rs"] {
            insert(&mut d, path, 0);
        }
        assert!(d.remove(Path::new("/r/a/x.rs")).is_some());
        d.hot.compact();
        assert_eq!(d.slots_named("x.rs"), [2]);
        assert_eq!(d.slots_named("only.rs"), [1]);
        assert_eq!(d.slots_named("other.rs"), [3]);
        assert_eq!(d.slots_named("é.rs"), [4]);
        d.shrink();
        assert_consistent(&d);
    }

    #[test]
    fn shared_and_single_names_resolve_as_their_tables_grow_and_shrink() {
        let mut d = IndexData::default();
        for (folder, name) in [("a", "f"), ("b", "f"), ("c", "only")] {
            for i in 0..200 {
                insert(&mut d, &format!("{folder}/{name}{i}.rs"), 0);
            }
        }
        let resolves = |d: &IndexData, i: u32| {
            assert_eq!(d.slots_named(&format!("f{i}.rs")), [i, 200 + i]);
            assert_eq!(d.slots_named(&format!("only{i}.rs")), [400 + i]);
        };
        (0..200).for_each(|i| resolves(&d, i));
        assert_consistent(&d);
        for i in 20..200 {
            for path in [format!("/r/a/f{i}.rs"), format!("/r/b/f{i}.rs"), format!("/r/c/only{i}.rs")] {
                assert!(d.remove(Path::new(&path)).is_some());
            }
            assert!(d.slots_named(&format!("f{i}.rs")).is_empty());
        }
        d.shrink();
        assert!(d.by_name.buckets() < 100, "{} buckets after a shrink", d.by_name.buckets());
        (0..20).for_each(|i| resolves(&d, i));
        assert_consistent(&d);
    }

    #[test]
    fn a_name_left_with_one_file_holds_no_list() {
        let mut d = IndexData::default();
        for folder in ["a", "b"] {
            for i in 0..200 {
                insert(&mut d, &format!("{folder}/f{i}.rs"), 0);
            }
        }
        // Leaves no room in the table of single names, so it grows as names come back to it.
        d.shrink();
        assert_eq!(d.by_name.lists(), 200);
        for i in 0..200 {
            assert!(d.remove(Path::new(&format!("/r/a/f{i}.rs"))).is_some());
        }
        assert_eq!(d.by_name.lists(), 0);
        let resolves = |d: &IndexData| {
            (0..200).for_each(|i| assert_eq!(d.slots_named(&format!("f{i}.rs")), [200 + i]));
        };
        resolves(&d);
        d.shrink();
        resolves(&d);
        insert(&mut d, "c/f0.rs", 0);
        assert_eq!(d.by_name.lists(), 1);
        assert_consistent(&d);
    }

    #[test]
    fn dirs_follow_inserts_and_removals() {
        let mut d = IndexData::default();
        insert(&mut d, "a/b/c.rs", 0);
        insert(&mut d, "a/d.rs", 0);
        insert(&mut d, "a/d.rs", 0);
        insert(&mut d, "top.rs", 0);
        let mut dirs: Vec<_> = d.dirs.iter().map(|(k, v)| (k.to_string(), v.1)).collect();
        dirs.sort();
        assert_eq!(dirs, [("a/".into(), 2), ("a/b/".into(), 1)]);
        assert_eq!(d.dirs["a/b/"].0, PathBuf::from("/r/a/b"));
        assert_consistent(&d);
        d.remove(Path::new("/r/a/b/c.rs"));
        assert!(!d.dirs.contains_key("a/b/"));
        assert_consistent(&d);
        d.remove_trees(&path_set(&["/r/a"]));
        assert!(d.dirs.is_empty());
        assert_consistent(&d);
    }

    #[test]
    fn remove_one_tree_matches_ancestor_lookup() {
        let paths = ["a/x.rs", "a/b/y.rs", "ab/z.rs", "a-b/z.rs", "top.rs", "中文/a.rs"];
        for dir in ["/r/a", "/r/a/", "/r/./a/b", "/r/top.rs", "/r/missing", "/r/中文", "/r"] {
            let mut d = IndexData::default();
            for path in paths {
                insert(&mut d, path, 1);
            }
            let dirs = path_set(&[dir]);
            let mut expected: Vec<_> =
                d.by_path.keys().filter(|p| p.ancestors().any(|a| dirs.contains(a))).map(|p| p.to_path_buf()).collect();
            let mut removed = d.remove_trees(&dirs);
            expected.sort();
            removed.sort();
            assert_eq!(removed, expected, "{dir}");
            assert_consistent(&d);
        }
    }

    #[test]
    fn remove_trees_takes_only_files_below_the_given_folders() {
        let mut d = IndexData::default();
        for path in ["a/x.rs", "a/b/y.rs", "ab/z.rs", "c/d/w.rs", "c/keep.rs", "top.rs"] {
            insert(&mut d, path, 1);
        }
        let mut gone = d.remove_trees(&path_set(&["/r/a", "/r/a/b", "/r/c/d", "/r/missing"]));
        gone.sort();
        assert_eq!(gone, ["/r/a/b/y.rs", "/r/a/x.rs", "/r/c/d/w.rs"].map(PathBuf::from));
        assert_eq!(d.file_count, 3);
        assert!(["/r/ab/z.rs", "/r/c/keep.rs", "/r/top.rs"].iter().all(|p| d.get(Path::new(p)).is_some()));
        assert_consistent(&d);
    }

    #[test]
    fn insert_replace_remove_keep_counts() {
        let mut d = IndexData::default();
        insert(&mut d, "a/b.rs", 2);
        insert(&mut d, "c.rs", 1);
        assert_eq!((d.file_count, d.symbol_count), (2, 3));
        insert(&mut d, "a/b.rs", 5);
        assert_eq!((d.file_count, d.symbol_count), (2, 6));
        assert_consistent(&d);
        assert!(d.remove(Path::new("/r/c.rs")).is_some());
        assert_eq!((d.file_count, d.symbol_count), (1, 5));
        assert_consistent(&d);
        insert(&mut d, "d.rs", 0);
        assert_eq!(d.files.len(), 2, "slot reused");
        assert_consistent(&d);
        assert_eq!(d.remove_trees(&path_set(&["/r/a"])), vec![PathBuf::from("/r/a/b.rs")]);
        assert_eq!((d.file_count, d.symbol_count), (1, 0));
        let slot = d.slot(Path::new("/r/d.rs")).unwrap();
        assert_eq!((d.name_of(slot), d.dir_of(slot)), ("d.rs", ""));
        insert(&mut d, "e.rs", 1);
        insert(&mut d, "f.rs", 1);
        d.remove(Path::new("/r/e.rs"));
        d.remove(Path::new("/r/f.rs"));
        d.shrink();
        assert_consistent(&d);
        assert_eq!(d.files.len(), 2, "trailing free slot dropped");
        assert_eq!(d.free, vec![0]);
        insert(&mut d, "g.rs", 1);
        assert_eq!((d.file_count, d.files.len()), (2, 2));
        assert_consistent(&d);
    }

    #[test]
    fn masks() {
        assert_eq!(char_mask("ab") & char_mask("Bad"), char_mask("ab"));
        assert_ne!(char_mask("z") & char_mask("abc"), char_mask("z"));
    }

    fn insert_symbols(d: &mut IndexData, path: &str, symbols: Vec<StoredSymbol>) {
        let record = FileRecord { symbols, ..Default::default() };
        let (e, s) = NewFile::new(PathBuf::from("/r").join(path), path.to_owned(), record);
        d.insert(e, s);
    }

    fn symbol(n: &str) -> StoredSymbol {
        StoredSymbol {
            name: n.to_owned(),
            kind: SymbolKind::Function,
            container: None,
            range: Range::default(),
            definition: true,
            bases: Vec::new(),
            flavor: None,
        }
    }

    #[test]
    fn compaction_keeps_entries_and_records_in_sync() {
        let mut d = IndexData::default();
        insert(&mut d, "a.rs", 3);
        insert(&mut d, "b/c.rs", 2);
        insert_symbols(&mut d, "a.rs", vec![symbol("fresh")]);
        d.shrink();
        assert_consistent(&d);
        assert_eq!(d.syms.head.len() as u32, d.symbol_count, "compaction drops dead symbol rows");
        let names = |d: &IndexData, p: &str| -> Vec<String> {
            d.record(d.slot(Path::new(p)).unwrap()).symbols.into_iter().map(|s| s.name).collect()
        };
        assert_eq!(names(&d, "/r/a.rs"), ["fresh"]);
        assert_eq!(names(&d, "/r/b/c.rs"), ["s0", "s1"]);
        assert_eq!(d.symbol_count, 3);
    }

    #[test]
    fn large_replacements_reclaim_symbol_storage() {
        let mut d = IndexData::default();
        insert_symbols(&mut d, "a.rs", (0..5_000).map(|i| symbol(&format!("old{i}"))).collect());
        assert_eq!(d.syms.head.len(), 5_000);
        insert_symbols(&mut d, "a.rs", vec![symbol("fresh")]);
        assert_eq!(d.syms.head.len(), 1, "dead symbol rows are reclaimed");
        assert_eq!((d.symbol_count, d.file_count), (1, 1));
        assert_consistent(&d);
    }

    /// Shrinks the text arena limit for the current test thread.
    struct ArenaLimit;

    impl ArenaLimit {
        fn set(limit: usize) -> Self {
            TEST_ARENA_LIMIT.set(limit);
            Self
        }
    }

    impl Drop for ArenaLimit {
        fn drop(&mut self) {
            TEST_ARENA_LIMIT.set(u32::MAX as usize);
        }
    }

    #[test]
    fn a_file_that_does_not_fit_the_text_arena_is_skipped() {
        let _limit = ArenaLimit::set(64);
        let mut d = IndexData::default();
        insert_symbols(&mut d, "a.rs", vec![symbol("first")]);
        insert_symbols(&mut d, "b.rs", vec![symbol(&"x".repeat(80))]);
        assert!(d.get(Path::new("/r/b.rs")).is_none(), "the overflowing file is left out");
        assert!(d.get(Path::new("/r/a.rs")).is_some());
        assert_eq!((d.file_count, d.symbol_count, d.skipped), (1, 1, 1));
        assert_consistent(&d);

        // A new version that doesn't fit drops the stale one instead of keeping it.
        insert_symbols(&mut d, "a.rs", vec![symbol(&"y".repeat(80))]);
        assert!(d.get(Path::new("/r/a.rs")).is_none());
        assert_eq!((d.file_count, d.symbol_count, d.skipped), (0, 0, 2));
        assert_consistent(&d);

        // Space left by replaced files is reclaimed before a file is given up on.
        insert_symbols(&mut d, "c.rs", vec![symbol(&"a".repeat(40))]);
        insert_symbols(&mut d, "c.rs", vec![symbol(&"b".repeat(40))]);
        assert_eq!(d.record(d.slot(Path::new("/r/c.rs")).unwrap()).symbols[0].name, "b".repeat(40));
        assert_eq!((d.file_count, d.symbol_count, d.skipped), (1, 1, 2));
        assert_consistent(&d);
    }

    /// Containers that repeat, interleave, are empty or are absent, and every optional column.
    fn members() -> Vec<StoredSymbol> {
        let member = |name: &str, container: &str| StoredSymbol { container: Some(container.into()), ..symbol(name) };
        vec![
            StoredSymbol {
                kind: SymbolKind::Class,
                bases: vec!["Base".into(), "pkg.Other".into()],
                flavor: Some(TypeFlavor::Object),
                ..symbol("Outer")
            },
            member("load", "Outer"),
            StoredSymbol { kind: SymbolKind::Class, ..member("Inner", "Outer") },
            member("run", "Inner"),
            StoredSymbol { definition: false, ..member("save", "Outer") },
            member("orphan", ""),
            symbol("free"),
            StoredSymbol { flavor: Some(TypeFlavor::Object), ..symbol("Lone") },
            StoredSymbol { bases: vec!["Ünit".into()], ..member("café", "Ünit") },
            member("thé", "Ünit"),
        ]
    }

    /// The arena bytes of `files` when each file holds a container once.
    fn shared_len(files: &[&[StoredSymbol]]) -> usize {
        files
            .iter()
            .map(|symbols| {
                let containers: std::collections::BTreeSet<&str> =
                    symbols.iter().filter_map(|s| s.container.as_deref()).collect();
                let own: usize = symbols.iter().map(|s| s.name.len() + s.bases.join("\0").len()).sum();
                own + containers.iter().map(|c| c.len()).sum::<usize>()
            })
            .sum()
    }

    /// `d` after a warm start from the snapshot of it.
    fn reloaded(d: &IndexData) -> IndexData {
        let cache = tempfile::tempdir().unwrap();
        let root = Path::new("/r");
        let store = crate::store::Store::open(cache.path(), root, "fp").unwrap();
        let filter = crate::filter::PathFilter::new(root, &Vec::new().into(), &[]);
        assert!(store.save_snapshot(d, &filter, std::time::SystemTime::now()).is_ok());
        let snapshot = store.load_snapshot().expect("snapshot");
        let files = (0..snapshot.len()).map(|i| (snapshot.file_entry(i, root), i)).collect();
        let mut loaded = IndexData::default();
        snapshot.load_into(&mut loaded, files, root);
        loaded
    }

    /// The loaded, compacted and inserted forms of one index, with the files each should hold.
    fn each_stage(check: impl Fn(&str, &IndexData, &[(&str, &[StoredSymbol])])) {
        let all = members();
        let mut d = IndexData::default();
        insert_symbols(&mut d, "a.rs", all.clone());
        insert_symbols(&mut d, "b.rs", all.clone());
        check("inserted", &d, &[("/r/a.rs", &all), ("/r/b.rs", &all)]);
        let fewer = all[..5].to_vec();
        insert_symbols(&mut d, "a.rs", fewer.clone());
        d.shrink();
        assert_eq!(d.syms.head.len(), 15, "compacted");
        let files: [(&str, &[StoredSymbol]); 2] = [("/r/a.rs", &fewer), ("/r/b.rs", &all)];
        check("compacted", &d, &files);
        let loaded = reloaded(&d);
        check("loaded", &loaded, &files);
        let mut compacted = loaded;
        insert_symbols(&mut compacted, "c.rs", all.clone());
        compacted.remove(Path::new("/r/c.rs"));
        compacted.shrink();
        check("loaded and compacted", &compacted, &files);
    }

    fn assert_reads_back(stage: &str, d: &IndexData, files: &[(&str, &[StoredSymbol])]) {
        for (path, symbols) in files {
            let read = d.record(d.slot(Path::new(path)).unwrap()).symbols;
            assert_eq!(format!("{read:?}"), format!("{symbols:?}"), "{stage} {path}");
        }
    }

    #[test]
    fn symbols_read_back_as_they_were_stored() {
        each_stage(|stage, d, files| {
            assert_reads_back(stage, d, files);
            assert_consistent(d);
        });
    }

    #[test]
    fn a_change_of_only_a_flavor_or_only_a_base_is_stored() {
        let mut d = IndexData::default();
        let mut symbols = members();
        insert_symbols(&mut d, "a.rs", symbols.clone());
        type Change = fn(&mut [StoredSymbol]);
        let changes: [(&str, Change); 4] = [
            ("flavor changed", |s| s[7].flavor = Some(TypeFlavor::Abstract)),
            ("flavor removed", |s| s[7].flavor = None),
            ("base changed", |s| s[0].bases[1] = "pkg.Else".into()),
            ("bases removed", |s| s[0].bases.clear()),
        ];
        for (stage, change) in changes {
            change(&mut symbols);
            insert_symbols(&mut d, "a.rs", symbols.clone());
            assert_reads_back(stage, &d, &[("/r/a.rs", &symbols)]);
        }
    }

    #[test]
    fn a_replaced_file_reads_back_before_compaction() {
        let all = members();
        let fewer = all[..5].to_vec();
        let mut d = IndexData::default();
        insert_symbols(&mut d, "a.rs", all.clone());
        insert_symbols(&mut d, "b.rs", all.clone());
        insert_symbols(&mut d, "a.rs", fewer.clone());
        assert_eq!(d.syms.head.len(), 25, "not compacted");
        let files: [(&str, &[StoredSymbol]); 2] = [("/r/a.rs", &fewer), ("/r/b.rs", &all)];
        assert_reads_back("replaced", &d, &files);
        assert_reads_back("loaded", &reloaded(&d), &files);
    }

    #[test]
    fn a_file_holds_each_container_once() {
        each_stage(|stage, d, files| {
            let symbols: Vec<&[StoredSymbol]> = files.iter().map(|(_, symbols)| *symbols).collect();
            assert_eq!(d.syms.text.len(), shared_len(&symbols), "{stage}");
        });
    }

    #[test]
    fn tree_removal_leaves_no_hot_rows_or_dirs() {
        let mut d = IndexData::default();
        insert(&mut d, "a/b/one.rs", 2);
        insert(&mut d, "a/b/two.rs", 3);
        insert(&mut d, "a/three.rs", 1);
        insert(&mut d, "elsewhere/four.rs", 1);
        assert_eq!(d.remove_trees(&path_set(&["/r/a"])).len(), 3);
        assert_consistent(&d);
        assert_eq!(d.hot.rows.iter().filter(|r| r.live).count(), 1);
        assert!(d.hot.row(0).is_none(), "removed slots have no live row");
        assert_eq!(d.dirs.len(), 1, "elsewhere/ only");
        assert_eq!(d.dirs_hot.rows.len(), 1);
        assert_eq!(d.symbol_count, 1);
        d.shrink();
        assert_eq!(d.syms.head.len() as u32, d.symbol_count);
        // Slots are reusable and the new row replaces the tombstone.
        insert(&mut d, "a/five.rs", 2);
        assert_consistent(&d);
        assert_eq!(d.file_count, 2);
    }

    #[test]
    fn shrink_file_slots_trims_trailing_empty_slots_and_preserves_middle_free_slots() {
        let mut d = IndexData::default();
        for i in 0..10 {
            insert(&mut d, &format!("f{i}.rs"), 1);
        }
        // Remove a middle slot (2) and all trailing slots (6..10).
        assert!(d.remove(Path::new("/r/f2.rs")).is_some());
        for i in 6..10 {
            assert!(d.remove(Path::new(&format!("/r/f{i}.rs"))).is_some());
        }
        d.shrink_file_slots();
        assert_eq!(d.files.len(), 6);
        assert_eq!(d.hot.rows.len(), 6);
        assert_eq!(d.free, vec![2]);
        assert_consistent(&d);
        // Re-inserting reuses slot 2 without out-of-bounds free indices.
        insert(&mut d, "reused.rs", 2);
        assert_eq!(d.slot(Path::new("/r/reused.rs")), Some(2));
        assert_consistent(&d);
    }
}

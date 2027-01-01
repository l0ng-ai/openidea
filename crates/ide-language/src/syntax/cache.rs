//! Syntax trees of open documents, kept up to date incrementally.
//!
//! Edits are applied to the cached tree as they happen (`Tree::edit`, cheap);
//! the re-parse is deferred to the next query and reuses the edited tree, so
//! Structure / folding / Extend Selection on a large file cost an incremental
//! parse instead of a full one.

use super::{
    Grammar, MAX_PARSE_BYTES, ParsedTree, PythonFacts, SpellingRegion, Syntax, SyntaxHighlights, TreeError, outline,
    parse_cancellable, selection,
};
use crate::FoldRange;
use ide_core::{DocId, LanguageId, OutlineItem, Range};
use ide_text::ByteEdit;
use parking_lot::{Mutex, MutexGuard};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tree_sitter::{InputEdit, Point, Tree};

/// At most this many trees are kept; the least recently used are dropped.
pub const MAX_CACHED_TREES: usize = 24;

/// Above this many byte edits in a single document version step, drop the cached tree and parse
/// freshly on the next query rather than replaying thousands of `Tree::edit` calls.
const MAX_INCREMENTAL_TREE_EDITS: usize = 1_000;

/// Counters for diagnostics (`app_metrics`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SyntaxCacheStats {
    /// Documents tracked (open and observed).
    pub documents: u32,
    /// Documents with a cached tree.
    pub trees: u32,
    /// Total text size of the documents with a cached tree.
    pub tree_text_bytes: u64,
    /// Queries answered from an up-to-date tree.
    pub hits: u64,
    /// Queries that re-parsed incrementally from an edited tree.
    pub incremental_parses: u64,
    /// Queries that parsed from scratch.
    pub full_parses: u64,
}

struct Entry {
    lang: LanguageId,
    /// Version of the document the tree (after `edit`s) describes.
    version: u32,
    /// Serializes cache-miss parses of this version; `edit` replaces it for the new version.
    gate: Arc<Mutex<()>>,
    tree: Option<Tree>,
    /// `tree` was edited since its last parse and must be re-parsed before use.
    stale: bool,
    /// `tree` came from a parse from scratch, not an incremental re-parse.
    scratch: bool,
    text_bytes: usize,
    last_used: Instant,
    memo: Memo,
}

/// Outline / folding computed from the tree at `version`. Several views ask
/// for the same version (Structure, breadcrumbs, code lens, folding gutter);
/// on a large file each answer is a walk over ~10⁶ nodes.
#[derive(Default)]
struct Memo {
    key: Option<(u32, LanguageId)>,
    outline: Option<Arc<Vec<OutlineItem>>>,
    folding: Option<Arc<Vec<FoldRange>>>,
    highlights: Option<Arc<Vec<u32>>>,
    script_ranges: Option<Arc<Vec<u32>>>,
}

impl Memo {
    fn is_for(&self, version: u32, lang: &LanguageId) -> bool {
        self.key.as_ref().is_some_and(|(v, l)| *v == version && l == lang)
    }

    /// Slot for results of `version`, dropping results of other versions.
    fn at(&mut self, version: u32, lang: &LanguageId) -> &mut Self {
        if !self.is_for(version, lang) {
            *self = Self { key: Some((version, lang.clone())), ..Self::default() };
        }
        self
    }
}

/// Per-document tree cache. Feed it from a document observer (`open` / `edit`
/// / `close`) and query it with the document's current text and version.
pub struct SyntaxCache {
    syntax: Arc<Syntax>,
    entries: Mutex<HashMap<DocId, Arc<Mutex<Entry>>>>,
    hits: AtomicU64,
    incremental: AtomicU64,
    full: AtomicU64,
}

/// The cached tree of `version` in `lang`, whether it is up to date, whether it
/// was parsed from scratch, and the entry's parse gate when the entry is at
/// that version in that language; a miss is `(None, false, false, None)`.
fn lookup(
    entry: &Option<Arc<Mutex<Entry>>>,
    version: u32,
    lang: &LanguageId,
) -> (Option<Tree>, bool, bool, Option<Arc<Mutex<()>>>) {
    let Some(entry) = entry else { return (None, false, false, None) };
    let mut e = entry.lock();
    e.last_used = Instant::now();
    if e.version == version && e.lang == *lang {
        (e.tree.clone(), !e.stale, e.scratch, Some(Arc::clone(&e.gate)))
    } else {
        (None, false, false, None)
    }
}

/// Waits for `gate`, giving up once `cancelled` returns true.
fn wait_for_gate<'a>(gate: &'a Mutex<()>, cancelled: &dyn Fn() -> bool) -> Result<MutexGuard<'a, ()>, TreeError> {
    loop {
        if cancelled() {
            return Err(TreeError::Cancelled);
        }
        if let Some(guard) = gate.try_lock_for(Duration::from_millis(10)) {
            return Ok(guard);
        }
    }
}

fn point(p: ide_text::BytePoint) -> Point {
    Point { row: p.row, column: p.col }
}

fn input_edit(e: &ByteEdit) -> InputEdit {
    InputEdit {
        start_byte: e.start_byte,
        old_end_byte: e.old_end_byte,
        new_end_byte: e.new_end_byte,
        start_position: point(e.start),
        old_end_position: point(e.old_end),
        new_end_position: point(e.new_end),
    }
}

impl SyntaxCache {
    pub fn new(syntax: Arc<Syntax>) -> Self {
        Self {
            syntax,
            entries: Mutex::default(),
            hits: AtomicU64::new(0),
            incremental: AtomicU64::new(0),
            full: AtomicU64::new(0),
        }
    }

    pub fn syntax(&self) -> &Arc<Syntax> {
        &self.syntax
    }

    /// Starts tracking a document. Nothing is parsed until the first query.
    pub fn open(&self, doc: DocId, lang: &LanguageId, version: u32) {
        let entry = Entry {
            lang: lang.clone(),
            version,
            gate: Arc::new(Mutex::new(())),
            tree: None,
            stale: false,
            scratch: false,
            text_bytes: 0,
            last_used: Instant::now(),
            memo: Memo::default(),
        };
        self.entries.lock().insert(doc, Arc::new(Mutex::new(entry)));
    }

    /// Applies the byte edits that took the document to `version`.
    pub fn edit(&self, doc: DocId, version: u32, edits: &[ByteEdit]) {
        let Some(entry) = self.entries.lock().get(&doc).cloned() else { return };
        let mut e = entry.lock();
        if e.version.wrapping_add(1) != version || edits.len() > MAX_INCREMENTAL_TREE_EDITS {
            // Missed an edit or a bulk rewrite: the tree is cheaper to re-parse from scratch.
            e.tree = None;
            e.stale = false;
        } else if let Some(tree) = e.tree.as_mut() {
            for edit in edits {
                tree.edit(&input_edit(edit));
            }
            e.stale |= !edits.is_empty();
        }
        if e.version != version {
            // The gate belongs to the new version.
            e.gate = Arc::new(Mutex::new(()));
            e.version = version;
        }
    }

    pub fn close(&self, doc: DocId) {
        self.entries.lock().remove(&doc);
    }

    /// Drops every cached tree (documents stay tracked). Returns how many were dropped.
    pub fn clear(&self) -> usize {
        let entries: Vec<_> = self.entries.lock().values().cloned().collect();
        entries
            .iter()
            .filter(|entry| {
                let mut e = entry.lock();
                e.text_bytes = 0;
                e.memo = Memo::default();
                e.tree.take().is_some()
            })
            .count()
    }

    pub fn stats(&self) -> SyntaxCacheStats {
        let entries: Vec<_> = self.entries.lock().values().cloned().collect();
        let mut stats = SyntaxCacheStats {
            documents: entries.len() as u32,
            hits: self.hits.load(Ordering::Relaxed),
            incremental_parses: self.incremental.load(Ordering::Relaxed),
            full_parses: self.full.load(Ordering::Relaxed),
            ..Default::default()
        };
        for entry in &entries {
            let e = entry.lock();
            if e.tree.is_some() {
                stats.trees += 1;
                stats.tree_text_bytes += e.text_bytes as u64;
            }
        }
        stats
    }

    /// The memoized outline, shared: a cache hit clones none of its `String`s.
    pub fn outline(&self, doc: DocId, lang: &LanguageId, version: u32, text: &str) -> Arc<Vec<OutlineItem>> {
        self.memoized(
            doc,
            lang,
            version,
            |m| &mut m.outline,
            || {
                self.with_tree(doc, lang, version, text, |g, tree, text| {
                    let query = g.outline_query()?;
                    // HTML documents answer from the cached tree, with nested
                    // <script> declarations.
                    Some(outline::outline_nested(g, query, tree, text, &|rl, rt| self.syntax.outline(rl, rt)))
                })
                // Web containers (Vue SFC / Svelte / JSP) have no grammar of their
                // own, hence no cached tree: the syntax layer answers with a fresh
                // HTML parse, which the memo covers per version.
                // shortcut: no incremental re-parse for containers, upgrade when
                // their trees join the cache.
                .or_else(|| self.syntax.web_outline(lang, text))
                .or_else(|| super::external::outline(lang, text))
                .or_else(|| self.syntax.builtin_outline(lang, text))
            },
        )
    }

    /// Python class facts from the cached tree, like [`Self::outline`]: an edit costs an
    /// incremental re-parse instead of a full one.
    pub fn python_facts(&self, doc: DocId, lang: &LanguageId, version: u32, text: &str) -> PythonFacts {
        self.with_tree(doc, lang, version, text, |g, tree, text| {
            (g.spec.name == "python").then(|| super::python_facts::extract(tree, text))
        })
        .unwrap_or_default()
    }

    /// The memoized folding ranges, shared like [`Self::outline`].
    pub fn folding(&self, doc: DocId, lang: &LanguageId, version: u32, text: &str) -> Arc<Vec<FoldRange>> {
        self.memoized(
            doc,
            lang,
            version,
            |m| &mut m.folding,
            || {
                self.with_tree(doc, lang, version, text, |g, tree, text| {
                    Some(self.syntax.folding_with_scripts(g, tree, text, lang))
                })
                .or_else(|| super::external::folding(lang, text))
                .or_else(|| self.syntax.web_folding(lang, text))
                .or_else(|| Some(self.syntax.custom_folding(lang, text)))
            },
        )
    }

    /// [`Syntax::script_ranges`] from the cached tree, shared like [`Self::outline`].
    pub fn script_ranges(&self, doc: DocId, lang: &LanguageId, version: u32, text: &str) -> Vec<u32> {
        Arc::unwrap_or_clone(self.memoized(
            doc,
            lang,
            version,
            |m| &mut m.script_ranges,
            || self.with_tree(doc, lang, version, text, |g, tree, text| Some(super::script_ranges_of(g, tree, text))),
        ))
    }

    /// Highlighting from the grammar's own query; empty without one.
    pub fn highlights(&self, doc: DocId, lang: &LanguageId, version: u32, text: &str) -> SyntaxHighlights {
        SyntaxHighlights::new(Arc::unwrap_or_clone(self.memoized(
            doc,
            lang,
            version,
            |m| &mut m.highlights,
            || {
                self.with_tree(doc, lang, version, text, |g, tree, text| {
                    self.syntax.highlight_data(lang, g, tree, text)
                })
                .or_else(|| super::external::highlights(lang, text))
                .or_else(|| self.syntax.builtin_highlights(lang, text))
            },
        )))
    }

    /// `compute()` once per document version; `None` (no grammar / query) is not memoized.
    /// Returns the `Arc` the memo holds; a caller that must own the result uses
    /// `Arc::unwrap_or_clone`.
    fn memoized<T: Clone>(
        &self,
        doc: DocId,
        lang: &LanguageId,
        version: u32,
        slot: impl Fn(&mut Memo) -> &mut Option<Arc<Vec<T>>>,
        compute: impl FnOnce() -> Option<Vec<T>>,
    ) -> Arc<Vec<T>> {
        let entry = self.entries.lock().get(&doc).cloned();
        if let Some(e) = &entry {
            let mut e = e.lock();
            if e.memo.is_for(version, lang)
                && let Some(hit) = slot(&mut e.memo).clone()
            {
                self.hits.fetch_add(1, Ordering::Relaxed);
                return hit;
            }
        }
        let Some(result) = compute() else { return Arc::new(Vec::new()) };
        let result = Arc::new(result);
        if let Some(e) = &entry {
            let mut e = e.lock();
            // Containers without their own grammar memoize their web outline too.
            // Never store an answer after the document moves on.
            if e.version == version
                && (e.tree.is_some() || (e.lang == *lang && self.syntax.web_grammar_name(lang) == Some("html")))
            {
                *slot(e.memo.at(version, lang)) = Some(result.clone());
            }
        }
        result
    }

    pub fn selection_ranges(
        &self,
        doc: DocId,
        lang: &LanguageId,
        version: u32,
        text: &str,
        offset_utf16: u32,
    ) -> Vec<Range> {
        self.with_tree(doc, lang, version, text, |_, tree, text| {
            Some(selection::selection_ranges(tree, text, offset_utf16))
        })
        .unwrap_or_else(|| selection::plain_selection_ranges(text, offset_utf16))
    }

    /// [`Syntax::spelling_regions`] from the cached tree; the parse gives up once
    /// `cancelled` returns true.
    pub fn spelling_regions(
        &self,
        doc: DocId,
        lang: &LanguageId,
        version: u32,
        text: &str,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Vec<SpellingRegion>, TreeError> {
        // An incremental re-parse can keep an error a parse from scratch no longer
        // finds (a JavaScript template string closed after the fact), losing
        // regions: a tree with errors is parsed from scratch, and stored. When the
        // tree being re-parsed already has one, skip the incremental parse.
        self.drop_tree_if(doc, lang, version, |e| {
            e.stale && e.tree.as_ref().is_some_and(|t| t.root_node().has_error())
        });
        let (g, tree, scratch) = self.tree_for(doc, lang, version, text, cancelled)?;
        if scratch || !tree.root_node().has_error() {
            return super::literals::spelling_regions(g.spec.name, &tree, text, cancelled);
        }
        // The replacement parse takes the version's parse gate like `tree_for`:
        // a concurrent query may already have stored a tree from scratch.
        let tree = loop {
            let entry = self.entries.lock().get(&doc).cloned();
            let (old, fresh, scratch, gate) = lookup(&entry, version, lang);
            if fresh
                && scratch
                && let Some(tree) = old
            {
                break tree;
            }
            let _guard = match &gate {
                Some(gate) => {
                    let guard = wait_for_gate(gate, cancelled)?;
                    let (old, fresh, scratch, current_gate) = lookup(&entry, version, lang);
                    if !current_gate.is_some_and(|current| Arc::ptr_eq(&current, gate)) {
                        continue;
                    }
                    if fresh
                        && scratch
                        && let Some(tree) = old
                    {
                        break tree;
                    }
                    Some(guard)
                }
                None => None,
            };
            let tree = parse_cancellable(&g.language, text, None, cancelled)?;
            self.full.fetch_add(1, Ordering::Relaxed);
            if let Some(entry) = &entry {
                let mut e = entry.lock();
                if e.version == version && e.lang == *lang {
                    // Results memoized from the replaced tree may lack what this one has.
                    e.tree = Some(tree.clone());
                    e.stale = false;
                    e.scratch = true;
                    e.memo = Memo::default();
                }
            }
            break tree;
        };
        super::literals::spelling_regions(g.spec.name, &tree, text, cancelled)
    }

    /// Drops the tree of `doc` at `version` when `drop` says so.
    fn drop_tree_if(&self, doc: DocId, lang: &LanguageId, version: u32, drop: impl FnOnce(&Entry) -> bool) {
        let Some(entry) = self.entries.lock().get(&doc).cloned() else { return };
        let mut e = entry.lock();
        if e.version == version && e.lang == *lang && drop(&e) {
            e.tree = None;
            e.stale = false;
        }
    }

    /// Lends an up-to-date tree for `text` (the document at `version`) to `f`;
    /// the parse (incremental when possible) gives up once `cancelled` returns
    /// true. Analysis crates (`ide-syntax`) build on this.
    pub fn with_parsed<R>(
        &self,
        doc: DocId,
        lang: &LanguageId,
        version: u32,
        text: &str,
        cancelled: &dyn Fn() -> bool,
        f: impl FnOnce(ParsedTree<'_>) -> R,
    ) -> Result<R, TreeError> {
        let (g, tree, _) = self.tree_for(doc, lang, version, text, cancelled)?;
        Ok(f(ParsedTree { grammar: g.spec.name, language: &g.language, tree: &tree, text }))
    }

    /// Runs `f` on an up-to-date tree for `text` (the document at `version`).
    fn with_tree<R>(
        &self,
        doc: DocId,
        lang: &LanguageId,
        version: u32,
        text: &str,
        f: impl FnOnce(&Grammar, &Tree, &str) -> Option<R>,
    ) -> Option<R> {
        let (g, tree, _) = self.tree_for(doc, lang, version, text, &|| false).ok()?;
        f(g, &tree, text)
    }

    /// An up-to-date tree for `text` (the document at `version`), and whether it
    /// was parsed from scratch.
    ///
    /// The entry lock is never held while parsing, so edits (which arrive on
    /// the typing path) never wait for a parse. Cache-miss parses of one
    /// version are serialized by that version's parse gate, so concurrent
    /// queries for the same version parse it once; `edit`, `open` and `close`
    /// never take that gate. A tree parsed for a version that was superseded
    /// meanwhile is used for this answer but not stored.
    fn tree_for(
        &self,
        doc: DocId,
        lang: &LanguageId,
        version: u32,
        text: &str,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<(&Grammar, Tree, bool), TreeError> {
        let g = self.syntax.grammar(lang).ok_or(TreeError::Unsupported)?;
        if text.len() > MAX_PARSE_BYTES {
            return Err(TreeError::TooLarge);
        }
        loop {
            let entry = self.entries.lock().get(&doc).cloned();
            let (old, fresh, scratch, gate) = lookup(&entry, version, lang);
            if fresh && let Some(tree) = old {
                self.hits.fetch_add(1, Ordering::Relaxed);
                return Ok((g, tree, scratch));
            }
            // Hits never take the gate; a query for a superseded or untracked
            // version parses at once without one.
            let (old, _guard) = match &gate {
                Some(gate) => {
                    let guard = wait_for_gate(gate, cancelled)?;
                    let (old, fresh, scratch, current_gate) = lookup(&entry, version, lang);
                    if !current_gate.is_some_and(|current| Arc::ptr_eq(&current, gate)) {
                        continue;
                    }
                    let old = match old {
                        Some(tree) if fresh => {
                            self.hits.fetch_add(1, Ordering::Relaxed);
                            return Ok((g, tree, scratch));
                        }
                        old => old,
                    };
                    (old, Some(guard))
                }
                None => (None, None),
            };
            let counter = if old.is_some() { &self.incremental } else { &self.full };
            let tree = parse_cancellable(&g.language, text, old.as_ref(), cancelled)?;
            counter.fetch_add(1, Ordering::Relaxed);
            let scratch = old.is_none();
            if let Some(entry) = &entry {
                let mut e = entry.lock();
                if e.version == version {
                    e.tree = Some(tree.clone());
                    e.stale = false;
                    e.scratch = scratch;
                    e.lang = lang.clone();
                    e.text_bytes = text.len();
                    drop(e);
                    // Only a stored tree makes room: an untracked document keeps none.
                    self.evict(doc);
                }
            }
            return Ok((g, tree, scratch));
        }
    }

    /// Keeps at most [`MAX_CACHED_TREES`] trees, never evicting `keep`.
    fn evict(&self, keep: DocId) {
        let entries: Vec<(DocId, Arc<Mutex<Entry>>)> =
            self.entries.lock().iter().map(|(id, e)| (*id, e.clone())).collect();
        let mut with_tree: Vec<(Instant, DocId, &Arc<Mutex<Entry>>)> = entries
            .iter()
            .filter(|(id, _)| *id != keep)
            .filter_map(|(id, entry)| {
                let e = entry.lock();
                e.tree.is_some().then_some((e.last_used, *id, entry))
            })
            .collect();
        let limit = MAX_CACHED_TREES.saturating_sub(1);
        if with_tree.len() <= limit {
            return;
        }
        with_tree.sort_by_key(|(t, _, _)| *t);
        let excess = with_tree.len() - limit;
        for (_, _, entry) in with_tree.into_iter().take(excess) {
            let mut e = entry.lock();
            e.tree = None;
            e.text_bytes = 0;
            e.memo = Memo::default();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::{ChangeSet, TextChange};
    use ide_text::Document;
    use std::sync::atomic::AtomicUsize;

    fn cache() -> SyntaxCache {
        SyntaxCache::new(Arc::new(Syntax::new()))
    }

    fn rust() -> LanguageId {
        LanguageId::new("rust")
    }

    const SRC: &str = "struct A { x: u32 }\n\nimpl A {\n    fn one(&self) -> u32 {\n        self.x\n    }\n}\n\n// a\n// b\nfn main() {\n    let v = vec![1, 2, 3];\n}\n";

    fn edit(doc: &mut Document, from: u32, to: u32, insert: &str) -> Vec<ByteEdit> {
        let cs = ChangeSet { changes: vec![TextChange { from, to, insert: insert.into() }] };
        doc.apply_detailed(doc.version(), &cs).unwrap().1
    }

    #[test]
    fn incremental_results_match_full_parse() {
        let cache = cache();
        let id = DocId::next();
        let mut doc = Document::new(SRC);
        cache.open(id, &rust(), doc.version());
        let first = cache.outline(id, &rust(), 0, &doc.text());
        assert_eq!(first.as_ref(), &cache.syntax().outline(&rust(), SRC));
        assert_eq!(cache.stats().full_parses, 1);
        cache.folding(id, &rust(), 0, &doc.text());
        assert_eq!(cache.stats().hits, 1);

        // A pseudo-random sequence of edits, compared against from-scratch parses.
        let inserts = ["fn two() {}\n", "x", "\n", "}", "impl B { fn b(&self) {} }\n", "/* c */", "é😀"];
        let mut seed = 17u32;
        for round in 0..60 {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            let len = doc.len_utf16();
            let at = doc.pos_to_offset(doc.offset_to_pos(seed % (len + 1)));
            let del = if round % 3 == 0 { (seed >> 8) % 4 } else { 0 };
            let to = doc.pos_to_offset(doc.offset_to_pos((at + del).min(len)));
            let edits = edit(&mut doc, at, to, inserts[(seed >> 16) as usize % inserts.len()]);
            cache.edit(id, doc.version(), &edits);
            let text = doc.text();
            let v = doc.version();
            assert_eq!(
                cache.outline(id, &rust(), v, &text).as_ref(),
                &cache.syntax().outline(&rust(), &text),
                "round {round}"
            );
            assert_eq!(
                cache.folding(id, &rust(), v, &text).as_ref(),
                &cache.syntax().folding(&rust(), &text),
                "round {round}"
            );
            let off = seed % (doc.len_utf16() + 1);
            assert_eq!(
                cache.selection_ranges(id, &rust(), v, &text, off),
                cache.syntax().selection_ranges(&rust(), &text, off),
                "round {round}"
            );
        }
        let stats = cache.stats();
        assert_eq!(stats.full_parses, 1, "{stats:?}");
        assert_eq!(stats.incremental_parses, 60);
        assert!(stats.hits >= 120);
        assert_eq!((stats.documents, stats.trees), (1, 1));
    }

    #[test]
    fn python_facts_match_full_parse_through_edits() {
        let python = LanguageId::new("python");
        let src = "class Base(ABC):\n    pass\n\nclass Child(Base):\n    def __init__(self, x):\n        self.x = x\n\n    def run(self):\n        return self.x\n";
        let cache = cache();
        let id = DocId::next();
        let mut doc = Document::new(src);
        cache.open(id, &python, doc.version());
        let check = |doc: &Document, round: &str| {
            let text = doc.text();
            let cached = cache.python_facts(id, &python, doc.version(), &text);
            assert_eq!(cached, cache.syntax().python_facts(&python, &text), "{round}");
        };
        let first = cache.python_facts(id, &python, doc.version(), &doc.text());
        assert_eq!(first.classes.len(), 2);
        assert_eq!(first.classes[1].bases, ["Base"]);
        assert_eq!(first.classes[1].methods.len(), 2);
        assert_eq!(first.classes[1].attributes, ["x"]);
        check(&doc, "open");

        // Each edit changes the facts and keeps the module parseable.
        let extra = "class Extra(pkg.Mixin):\n    pass\n\n";
        let edits = edit(&mut doc, 0, 0, extra);
        cache.edit(id, doc.version(), &edits);
        check(&doc, "prepend class");
        let end = doc.len_utf16();
        let edits = edit(&mut doc, end, end, "\n    def stop(self):\n        self.stopped = True\n");
        cache.edit(id, doc.version(), &edits);
        check(&doc, "add method");
        let at = doc.text().find("    def run(self):\n").unwrap() as u32;
        let edits = edit(&mut doc, at, at, "    # noinspection ALL\n");
        cache.edit(id, doc.version(), &edits);
        check(&doc, "add suppression");
        let end = doc.len_utf16();
        let edits = edit(&mut doc, end, end, "\ndef helper():\n    Base = 1\n");
        cache.edit(id, doc.version(), &edits);
        check(&doc, "add shadowing");
        let edits = edit(&mut doc, 0, extra.len() as u32, "");
        cache.edit(id, doc.version(), &edits);
        check(&doc, "remove class");

        let stats = cache.stats();
        assert_eq!(stats.full_parses, 1, "{stats:?}");
        assert_eq!(stats.incremental_parses, 5, "{stats:?}");
        // A non-Python language has no facts.
        assert_eq!(cache.python_facts(DocId::next(), &rust(), 0, "class C {}"), PythonFacts::default());
    }

    #[test]
    fn spelling_regions_match_full_parse_through_edits_and_undo() {
        let java = LanguageId::new("java");
        let member =
            "    /** Returns the vaule. */\n    String nmae(int cuont) { return \"teh \\\"x\\\"\"; } // trailng\n";
        let src = format!("package p;\n\nclass Biig {{\n{}}}\n", member.repeat(2000));
        let cache = cache();
        let id = DocId::next();
        let mut doc = Document::new(&src);
        cache.open(id, &java, doc.version());
        let check = |doc: &Document, round: &str| {
            let text = doc.text();
            let cached = cache.spelling_regions(id, &java, doc.version(), &text, &|| false).unwrap();
            assert_eq!(cached, cache.syntax().spelling_regions(&java, &text).unwrap(), "{round}");
        };
        check(&doc, "open");

        let inserts = ["/* c */", "\"s\"", "int wrd;\n", "}", "{", "\n", "é😀", "/**"];
        let mut seed = 29u32;
        let mut undo = Vec::new();
        for round in 0..20 {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            let at = doc.pos_to_offset(doc.offset_to_pos(seed % (doc.len_utf16() + 1)));
            let insert = inserts[(seed >> 16) as usize % inserts.len()];
            let edits = edit(&mut doc, at, at, insert);
            cache.edit(id, doc.version(), &edits);
            undo.push((at, at + insert.encode_utf16().count() as u32));
            check(&doc, &format!("edit {round}"));
        }
        for (round, (from, to)) in undo.into_iter().rev().enumerate() {
            let edits = edit(&mut doc, from, to, "");
            cache.edit(id, doc.version(), &edits);
            check(&doc, &format!("undo {round}"));
        }
        assert_eq!(doc.text(), src);

        // A version the cache has not seen is parsed from scratch.
        let full = cache.stats().full_parses;
        let text = format!("// wrng\n{src}");
        let cached = cache.spelling_regions(id, &java, 999, &text, &|| false).unwrap();
        assert_eq!(cached, cache.syntax().spelling_regions(&java, &text).unwrap());
        assert_eq!(cache.stats().full_parses, full + 1);
        assert_eq!(cache.spelling_regions(id, &java, 999, &text, &|| true), Err(TreeError::Cancelled));
    }

    #[test]
    fn spelling_regions_after_closing_a_js_template_string() {
        let js = LanguageId::new("javascript");
        let cache = cache();
        let id = DocId::next();
        let mut doc = Document::new("const message = `mesage << world\ntext");
        cache.open(id, &js, 0);
        cache.spelling_regions(id, &js, 0, &doc.text(), &|| false).unwrap();
        let end = doc.len_utf16();
        let edits = edit(&mut doc, end, end, "`");
        cache.edit(id, doc.version(), &edits);
        let text = doc.text();
        cache.folding(id, &js, doc.version(), &text);
        assert_eq!(
            cache.spelling_regions(id, &js, doc.version(), &text, &|| false).unwrap(),
            cache.syntax().spelling_regions(&js, &text).unwrap()
        );
        // The tree from scratch replaces the incremental one for the other views too.
        assert_eq!(cache.folding(id, &js, doc.version(), &text).as_ref(), &cache.syntax().folding(&js, &text));
    }

    #[test]
    fn spelling_regions_reparse_trees_with_errors_from_scratch() {
        let java = LanguageId::new("java");
        let cache = cache();
        let id = DocId::next();
        let mut doc = Document::new("class A {\n    // a mesage\n    int x;\n}\n");
        cache.open(id, &java, 0);
        let step = |doc: &mut Document, at: u32, to: u32, insert: &str| {
            let edits = edit(doc, at, to, insert);
            cache.edit(id, doc.version(), &edits);
            let text = doc.text();
            let before = cache.stats();
            let cached = cache.spelling_regions(id, &java, doc.version(), &text, &|| false).unwrap();
            assert_eq!(cached, cache.syntax().spelling_regions(&java, &text).unwrap(), "{text:?}");
            let after = cache.stats();
            (after.full_parses - before.full_parses, after.incremental_parses - before.incremental_parses)
        };
        cache.spelling_regions(id, &java, 0, &doc.text(), &|| false).unwrap();
        // The first error costs an incremental parse, then one from scratch.
        assert_eq!(step(&mut doc, 30, 30, " = ;"), (1, 1));
        // Edits while it lasts parse from scratch only, as without the cache.
        assert_eq!(step(&mut doc, 0, 0, "// wrng\n"), (1, 0));
        // Fixing it: still from scratch (the tree had the error); then incremental again.
        let at = doc.text().find(" = ;").unwrap() as u32;
        assert_eq!(step(&mut doc, at, at + 4, ""), (1, 0));
        assert_eq!(step(&mut doc, 0, 0, "// teh\n"), (0, 1));
    }

    #[test]
    fn untracked_documents_evict_nothing() {
        let cache = cache();
        let ids: Vec<DocId> = (0..MAX_CACHED_TREES).map(|_| DocId::next()).collect();
        for id in &ids {
            cache.open(*id, &rust(), 0);
            cache.outline(*id, &rust(), 0, SRC);
        }
        cache.spelling_regions(DocId::next(), &rust(), 0, SRC, &|| false).unwrap();
        assert_eq!(cache.stats().trees as usize, MAX_CACHED_TREES);
    }

    #[test]
    fn repeated_queries_for_a_version_reuse_the_result() {
        let cache = cache();
        let id = DocId::next();
        let mut doc = Document::new(SRC);
        cache.open(id, &rust(), 0);
        let text = doc.text();
        let outline = cache.outline(id, &rust(), 0, &text);
        let folds = cache.folding(id, &rust(), 0, &text);
        let before = cache.stats();
        assert_eq!(cache.outline(id, &rust(), 0, &text), outline);
        assert_eq!(cache.folding(id, &rust(), 0, &text), folds);
        let after = cache.stats();
        assert_eq!(after.hits, before.hits + 2);
        assert_eq!((after.full_parses, after.incremental_parses), (before.full_parses, before.incremental_parses));

        // After an edit the answer describes the new text.
        let edits = edit(&mut doc, 0, 0, "fn added() {}\n");
        cache.edit(id, doc.version(), &edits);
        let text = doc.text();
        let edited = cache.outline(id, &rust(), 1, &text);
        assert_eq!(edited.as_ref(), &cache.syntax().outline(&rust(), &text));
        assert_ne!(edited, outline);
        // Another language at the same version is not answered from the memo.
        assert!(cache.outline(id, &LanguageId::new("plaintext"), 1, &text).is_empty());
    }

    #[test]
    fn web_outline_memo_tracks_versions_without_a_cached_tree() {
        for language in ["html", "vue", "svelte", "jsp"] {
            let cache = cache();
            let id = DocId::next();
            let lang = LanguageId::new(language);
            let mut doc = Document::new("<script setup lang=ts>const first = 1;</script>");
            cache.open(id, &lang, 0);
            let first = cache.outline(id, &lang, 0, &doc.text());
            let hits = cache.stats().hits;
            assert_eq!(cache.outline(id, &lang, 0, &doc.text()), first);
            assert_eq!(cache.stats().hits, hits + 1, "{language}: memo hit");

            let edits = edit(&mut doc, 0, 0, "<script>const second = 2;</script>\n");
            cache.edit(id, doc.version(), &edits);
            let second = cache.outline(id, &lang, doc.version(), &doc.text());
            assert_ne!(second, first);
            assert_eq!(second.as_ref(), &cache.syntax().outline(&lang, &doc.text()));
            // An older query must not replace the current version's memo.
            cache.outline(id, &lang, 0, "<script>const old = 0;</script>");
            let hits = cache.stats().hits;
            assert_eq!(cache.outline(id, &lang, doc.version(), &doc.text()), second);
            assert_eq!(cache.stats().hits, hits + 1);
            cache.clear();
            assert!(cache.entries.lock().get(&id).unwrap().lock().memo.outline.is_none());
            cache.close(id);
        }
    }

    #[test]
    fn version_mismatch_and_lifecycle() {
        let cache = cache();
        let id = DocId::next();
        let mut doc = Document::new(SRC);
        cache.open(id, &rust(), 0);
        cache.outline(id, &rust(), 0, &doc.text());
        // An edit the cache never saw: next edit notification is out of order.
        edit(&mut doc, 0, 0, "// x\n");
        let edits = edit(&mut doc, 0, 0, "// y\n");
        cache.edit(id, doc.version(), &edits);
        let text = doc.text();
        assert_eq!(cache.outline(id, &rust(), 2, &text).as_ref(), &cache.syntax().outline(&rust(), &text));
        assert_eq!(cache.stats().full_parses, 2, "dropped tree re-parses from scratch");

        // A query for a version the cache has not reached is answered but not stored.
        let before = cache.stats();
        cache.outline(id, &rust(), 7, &text);
        cache.outline(id, &rust(), 2, &text);
        let after = cache.stats();
        assert_eq!(after.full_parses, before.full_parses + 1);
        assert_eq!(after.hits, before.hits + 1);

        assert_eq!(cache.clear(), 1);
        assert_eq!(cache.stats().trees, 0);
        cache.close(id);
        assert_eq!(cache.stats().documents, 0);
        // Untracked documents and unsupported languages still work.
        assert!(!cache.outline(id, &rust(), 2, &text).is_empty());
        assert!(cache.outline(id, &LanguageId::new("plaintext"), 0, "x").is_empty());
        assert!(!cache.selection_ranges(id, &LanguageId::new("plaintext"), 0, "ab cd", 1).is_empty());
    }

    #[test]
    fn evicts_least_recently_used() {
        let cache = cache();
        let ids: Vec<DocId> = (0..MAX_CACHED_TREES + 4).map(|_| DocId::next()).collect();
        for id in &ids {
            cache.open(*id, &rust(), 0);
            cache.outline(*id, &rust(), 0, SRC);
        }
        let stats = cache.stats();
        assert_eq!(stats.trees as usize, MAX_CACHED_TREES);
        assert_eq!(stats.documents as usize, ids.len());
        // The most recent one is still cached.
        let hits = stats.hits;
        cache.outline(*ids.last().unwrap(), &rust(), 0, SRC);
        assert_eq!(cache.stats().hits, hits + 1);
    }

    #[test]
    fn concurrent_queries_parse_a_version_once() {
        let cache = Arc::new(cache());
        let id = DocId::next();
        let src = SRC.repeat(2000);
        let mut doc = Document::new(&src);
        cache.open(id, &rust(), doc.version());
        let run = |text: &str, version: u32| {
            let expected_outline = cache.syntax().outline(&rust(), text);
            let expected_folding = cache.syntax().folding(&rust(), text);
            let barrier = std::sync::Barrier::new(8);
            std::thread::scope(|scope| {
                let mut outlines = Vec::new();
                let mut foldings = Vec::new();
                for _ in 0..4 {
                    let cache = Arc::clone(&cache);
                    let lang = rust();
                    let barrier = &barrier;
                    outlines.push(scope.spawn(move || {
                        let _ = barrier.wait();
                        cache.outline(id, &lang, version, text)
                    }));
                }
                for _ in 0..4 {
                    let cache = Arc::clone(&cache);
                    let lang = rust();
                    let barrier = &barrier;
                    foldings.push(scope.spawn(move || {
                        let _ = barrier.wait();
                        cache.folding(id, &lang, version, text)
                    }));
                }
                for handle in outlines {
                    assert_eq!(handle.join().unwrap().as_ref(), &expected_outline);
                }
                for handle in foldings {
                    assert_eq!(handle.join().unwrap().as_ref(), &expected_folding);
                }
            });
        };

        let text = doc.text();
        let before = cache.stats();
        run(&text, doc.version());
        let after = cache.stats();
        assert_eq!(after.full_parses - before.full_parses, 1, "{after:?}");
        assert_eq!(after.incremental_parses - before.incremental_parses, 0, "{after:?}");
        assert_eq!(after.hits - before.hits, 7, "{after:?}");

        // After an edit the same burst does a single incremental parse.
        let edits = edit(&mut doc, 0, 0, "fn added() {}\n");
        cache.edit(id, doc.version(), &edits);
        let text = doc.text();
        let before = cache.stats();
        run(&text, doc.version());
        let after = cache.stats();
        assert_eq!(after.full_parses - before.full_parses, 0, "{after:?}");
        assert_eq!(after.incremental_parses - before.incremental_parses, 1, "{after:?}");
        assert_eq!(after.hits - before.hits, 7, "{after:?}");
    }

    #[test]
    fn query_for_new_version_runs_while_old_version_gate_is_held() {
        let cache = Arc::new(cache());
        let id = DocId::next();
        let mut doc = Document::new(SRC);
        cache.open(id, &rust(), doc.version());
        let entry = cache.entries.lock().get(&id).cloned().unwrap();
        let old_gate = Arc::clone(&entry.lock().gate);
        let old_guard = old_gate.lock();
        let edits = edit(&mut doc, 0, 0, "fn added() {}\n");
        cache.edit(id, doc.version(), &edits);
        let new_gate = Arc::clone(&entry.lock().gate);
        assert!(!Arc::ptr_eq(&old_gate, &new_gate));

        let text = doc.text();
        let version = doc.version();
        let expected = cache.syntax().outline(&rust(), &text);
        let (tx, rx) = std::sync::mpsc::channel();
        let worker_cache = Arc::clone(&cache);
        let worker_text = text.clone();
        let worker_lang = rust();
        let handle = std::thread::spawn(move || {
            let outline = worker_cache.outline(id, &worker_lang, version, &worker_text);
            tx.send(outline).unwrap();
        });
        let received = rx.recv_timeout(std::time::Duration::from_secs(10));
        drop(old_guard);
        handle.join().unwrap();
        let outline = received.expect("query for the new version waited for the old version's gate");
        assert_eq!(outline.as_ref(), &expected);
    }

    #[test]
    fn cancelled_waiter_returns_before_the_gate_is_released() {
        let cache = Arc::new(cache());
        let id = DocId::next();
        let doc = Document::new(SRC);
        cache.open(id, &rust(), 0);
        let text = doc.text();
        let entry = cache.entries.lock().get(&id).cloned().unwrap();
        let gate = Arc::clone(&entry.lock().gate);
        let guard = gate.lock();
        let calls = Arc::new(AtomicUsize::new(0));
        let (tx, rx) = std::sync::mpsc::channel();
        let worker_cache = Arc::clone(&cache);
        let worker_text = text.clone();
        let worker_lang = rust();
        let worker_calls = Arc::clone(&calls);
        let handle = std::thread::spawn(move || {
            let cancelled = || worker_calls.fetch_add(1, Ordering::Relaxed) > 0;
            let result = worker_cache.with_parsed(id, &worker_lang, 0, &worker_text, &cancelled, |_| ());
            tx.send(result).unwrap();
        });
        let received = rx.recv_timeout(std::time::Duration::from_secs(2));
        drop(guard);
        handle.join().unwrap();
        let result = received.expect("cancelled waiter did not return while the gate was held");
        assert_eq!(result, Err(TreeError::Cancelled));
        assert_eq!(cache.stats().full_parses, 0, "cancelled waiter must not parse");
        let outline = cache.outline(id, &rust(), 0, &text);
        assert_eq!(outline.as_ref(), &cache.syntax().outline(&rust(), &text));
    }

    #[test]
    fn cancelled_parse_releases_the_parse_gate() {
        let rust_cache = cache();
        let id = DocId::next();
        let src = SRC.repeat(2000);
        let doc = Document::new(&src);
        rust_cache.open(id, &rust(), doc.version());
        let text = doc.text();
        assert_eq!(rust_cache.spelling_regions(id, &rust(), 0, &text, &|| true), Err(TreeError::Cancelled));
        // A gate leaked on the cancelled parse would deadlock this query.
        let outline = rust_cache.outline(id, &rust(), 0, &text);
        assert_eq!(outline.as_ref(), &rust_cache.syntax().outline(&rust(), &text));
        assert_eq!(rust_cache.stats().full_parses, 1);

        // The replacement parse in spelling_regions releases the gate on cancellation too.
        let java = LanguageId::new("java");
        let java_cache = cache();
        let id = DocId::next();
        let member =
            "    /** Returns the vaule. */\n    String nmae(int cuont) { return \"teh \\\"x\\\"\"; } // trailng\n";
        let src = format!("class Biig {{\n{}\n    int x;\n}}\n", member.repeat(2000));
        let mut doc = Document::new(&src);
        java_cache.open(id, &java, 0);
        // Parses from scratch; a non-Python document keeps the tree but no facts.
        java_cache.python_facts(id, &java, 0, &doc.text());
        let at = doc.text().find("int x;").unwrap() as u32;
        let edits = edit(&mut doc, at, at, " = ;");
        java_cache.edit(id, doc.version(), &edits);
        let text = doc.text();
        // Incremental parse: the tree keeps the error, so spelling_regions replaces it.
        java_cache.python_facts(id, &java, doc.version(), &text);
        assert_eq!(java_cache.spelling_regions(id, &java, doc.version(), &text, &|| true), Err(TreeError::Cancelled));
        assert_eq!(
            java_cache.spelling_regions(id, &java, doc.version(), &text, &|| false).unwrap(),
            java_cache.syntax().spelling_regions(&java, &text).unwrap()
        );
    }

    #[test]
    fn bulk_edits_drop_cached_tree_for_fresh_parse() {
        let cache = cache();
        let id = DocId::next();
        let src = "fn alpha() {}\nfn beta() {}\n";
        cache.open(id, &rust(), 0);
        let _ = cache.outline(id, &rust(), 0, src);
        assert_eq!(cache.stats().full_parses, 1);

        let bulk: Vec<ByteEdit> = vec![ByteEdit::default(); MAX_INCREMENTAL_TREE_EDITS + 1];
        cache.edit(id, 1, &bulk);
        let updated = "fn gamma() {}\n";
        let outline = cache.outline(id, &rust(), 1, updated);
        assert_eq!(outline.as_ref(), &cache.syntax().outline(&rust(), updated));
        assert_eq!(cache.stats().full_parses, 2);
        assert_eq!(cache.stats().incremental_parses, 0);
    }
}

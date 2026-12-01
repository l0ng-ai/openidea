//! Grammar checking for Proofreading › Grammar: Harper's English rules
//! (`harper-core`, run in process) over the comments and docstrings of source
//! files, Markdown and plain text, and commit messages. Harper's own spell
//! check stays off; Proofreading › Typo covers spelling.

use harper_core::linting::{FlatConfig, LintGroup, Suggestion};
use harper_core::parsers::{Markdown, MarkdownOptions, PlainEnglish};
use harper_core::spell::{Dictionary, FstDictionary, MergedDictionary, MutableDictionary};
use harper_core::{Dialect, DictWordMetadata, Document};
use ide_core::{Pos, Range};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::sync::Arc;

/// Harper's spelling rule, always off.
const SPELL_CHECK: &str = "SpellCheck";

/// Characters checked per text at most: whole paragraphs and comments up to
/// this many are checked, the rest of the text is not.
pub const MAX_CHARS: usize = 120_000;

/// Markdown and plain text are checked in pieces of about this many bytes
/// (whole paragraphs), so a cancelled check stops soon.
const CHUNK_BYTES: usize = 4_000;

/// Engines kept for different dialects or word lists (project windows).
const MAX_ENGINES: usize = 3;

/// What a [`Block`] holds, which decides what is stripped before checking.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BlockKind {
    /// A comment: its markers (`//`, `#`, `/*`, `*`, `--`…) are not text.
    Comment,
    /// A string statement (Python docstring): quotes and `>>>` lines are not text.
    Docstring,
    /// Markdown: code blocks and spans are skipped.
    Markdown,
    /// Plain text (a commit message).
    Plain,
}

/// A byte range of the text to check.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Block {
    pub start: usize,
    pub end: usize,
    pub kind: BlockKind,
}

/// One edit that resolves a problem.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct GrammarFix {
    /// UTF-16 range replaced (empty to insert).
    pub range: Range,
    pub text: String,
}

/// A grammar problem.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GrammarProblem {
    /// UTF-16 range of the flagged text.
    pub range: Range,
    /// The flagged text as the document has it (comment markers included,
    /// `\r\n` as `\n`).
    pub text: String,
    /// Harper's rule name (`AnA`), what "Disable rule" turns off.
    pub rule: String,
    pub message: String,
    /// Edits Harper suggests, best first; none when the text spans comment markers.
    pub fixes: Vec<GrammarFix>,
    /// The flagged text is one word Harper's dictionary lacks (a name, a
    /// term): saving it to the spelling dictionary makes Harper accept it.
    pub unknown_word: bool,
}

/// A rule the Grammar settings page lists.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct GrammarRule {
    pub name: String,
    pub description: String,
}

/// How to check: dialect, rules turned off, words to accept.
#[derive(Clone, Debug, Default)]
pub struct Options {
    /// `american` (default), `british`, `canadian`, `australian`, `indian`.
    pub dialect: String,
    pub disabled_rules: Vec<String>,
    /// Words of the spelling dictionaries, which Harper accepts too.
    pub words: Vec<String>,
}

fn dialect(name: &str) -> Dialect {
    match name.to_ascii_lowercase().as_str() {
        "british" => Dialect::British,
        "canadian" => Dialect::Canadian,
        "australian" => Dialect::Australian,
        "indian" => Dialect::Indian,
        _ => Dialect::American,
    }
}

/// Harper's dictionary and rules for one dialect and word list (the shared
/// dictionary takes about a second and 150 MB to load once).
struct Engine {
    dictionary: Arc<MergedDictionary>,
    group: LintGroup,
    /// Harper's curated rule settings, restored before each check.
    defaults: FlatConfig,
}

impl Engine {
    fn new(dialect: Dialect, words: &[String]) -> Self {
        let mut user = MutableDictionary::new();
        for w in words {
            user.append_word_str(w, DictWordMetadata::default());
        }
        let mut dictionary = MergedDictionary::new();
        dictionary.add_dictionary(FstDictionary::curated());
        dictionary.add_dictionary(Arc::new(user));
        let dictionary = Arc::new(dictionary);
        let group = LintGroup::new_curated(dictionary.clone(), dialect);
        let defaults = group.config.clone();
        Self { dictionary, group, defaults }
    }
}

type EngineKey = (Dialect, Vec<String>);

/// Engines by dialect and words, the most recently used last. Each has its
/// own lock, so a long check in one project does not hold up another's.
static ENGINES: Mutex<Vec<(EngineKey, Arc<Mutex<Engine>>)>> = Mutex::new(Vec::new());

/// Held while an engine is built, so two checks wanting the same new engine
/// build it once.
static BUILDING: Mutex<()> = Mutex::new(());

/// The cached engine for `key`, now the most recently used.
fn cached(key: &EngineKey) -> Option<Arc<Mutex<Engine>>> {
    let mut all = ENGINES.lock();
    let i = all.iter().position(|(k, _)| k == key)?;
    let entry = all.remove(i);
    let engine = entry.1.clone();
    all.push(entry);
    Some(engine)
}

fn engine_for(key: EngineKey) -> Arc<Mutex<Engine>> {
    if let Some(engine) = cached(&key) {
        return engine;
    }
    // Built without holding the cache lock (about half a second), so checks
    // with cached engines go on meanwhile.
    let _building = BUILDING.lock();
    if let Some(engine) = cached(&key) {
        return engine;
    }
    let engine = Arc::new(Mutex::new(Engine::new(key.0, &key.1)));
    let mut all = ENGINES.lock();
    if all.len() >= MAX_ENGINES {
        all.remove(0);
    }
    all.push((key, engine.clone()));
    engine
}

/// Runs `f` with the engine for `options`, its rules set from them.
fn with_engine<T>(options: &Options, f: impl FnOnce(&mut Engine) -> T) -> T {
    let mut words: Vec<String> = options.words.iter().filter(|w| !w.trim().is_empty()).cloned().collect();
    words.sort();
    words.dedup();
    let engine = engine_for((dialect(&options.dialect), words));
    let mut engine = engine.lock();
    let Engine { group, defaults, .. } = &mut *engine;
    group.config = defaults.clone();
    group.config.set_rule_enabled(SPELL_CHECK, false);
    // A name Harper does not know (a rule since removed, a typo in the settings file) is skipped.
    for rule in options.disabled_rules.iter().filter(|r| defaults.has_rule(r)) {
        group.config.set_rule_enabled(rule, false);
    }
    f(&mut engine)
}

/// Every rule but Harper's spell check, by name (from any engine: the rules
/// are the same for every dialect and word list).
pub fn rules() -> Vec<GrammarRule> {
    let engine = ENGINES.lock().last().map(|(_, e)| e.clone());
    let engine = engine.unwrap_or_else(|| engine_for((Dialect::American, Vec::new())));
    let engine = engine.lock();
    let mut out: Vec<GrammarRule> = engine
        .group
        .all_descriptions()
        .into_iter()
        .filter(|(name, _)| *name != SPELL_CHECK)
        .map(|(name, description)| GrammarRule { name: name.to_string(), description: description.to_string() })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// `block` (Markdown or plain text) in pieces of whole paragraphs of about
/// [`CHUNK_BYTES`]; a fenced code block is never split.
fn chunks(text: &str, block: Block) -> Vec<Block> {
    let mut out = Vec::new();
    let mut start = block.start;
    let mut fence = false;
    let mut at = block.start;
    for line in text[block.start..block.end].split_inclusive('\n') {
        let trimmed = line.trim_start();
        if block.kind == BlockKind::Markdown && (trimmed.starts_with("```") || trimmed.starts_with("~~~")) {
            fence = !fence;
        }
        at += line.len();
        if !fence && line.trim().is_empty() && at - start >= CHUNK_BYTES {
            out.push(Block { start, end: at, kind: block.kind });
            start = at;
        }
    }
    if start < block.end {
        out.push(Block { start, end: block.end, kind: block.kind });
    }
    out
}

/// The checked text of a block: its characters and, for each, its byte offset
/// in the document (one more entry: the end).
struct Stripped {
    chars: Vec<char>,
    offsets: Vec<usize>,
}

impl Stripped {
    fn push(&mut self, text: &str, at: usize) {
        for (i, c) in text.char_indices() {
            self.chars.push(c);
            self.offsets.push(at + i);
        }
    }
}

/// The comment markers at the start of `line` (after indentation): `//`,
/// `///`, `/*`, `*`, `#`, `--`, `;`, `%`, `<!--`, then one space.
fn leading_marker(line: &str) -> usize {
    let indent = line.len() - line.trim_start().len();
    let rest = &line[indent..];
    let mut n = 0;
    let bytes = rest.as_bytes();
    while n < bytes.len() {
        match bytes[n] {
            b'/' | b'*' | b'#' | b'!' | b';' | b'%' => n += 1,
            b'-' if bytes.get(n + 1) == Some(&b'-') => n += 2,
            b'<' if rest[n..].starts_with("<!--") => n += 4,
            _ => break,
        }
    }
    if n > 0 && bytes.get(n) == Some(&b' ') {
        n += 1;
    }
    indent + n
}

/// The length of `line` without its closing marker: `*/` (with more `*`) or `-->`.
fn before_closing_marker(line: &str) -> usize {
    let t = line.trim_end();
    t.strip_suffix("*/")
        .map(|b| b.trim_end_matches('*'))
        .or_else(|| t.strip_suffix("-->"))
        .unwrap_or(t)
        .trim_end()
        .len()
}

/// `block`'s text without what is not prose: comment markers, docstring
/// quotes and doctest lines; Markdown and plain text unchanged.
fn strip(text: &str, block: Block) -> Stripped {
    let mut out = Stripped { chars: Vec::new(), offsets: Vec::new() };
    let body = &text[block.start..block.end];
    match block.kind {
        BlockKind::Markdown | BlockKind::Plain => out.push(body, block.start),
        BlockKind::Comment => {
            let mut at = block.start;
            for line in body.split_inclusive('\n') {
                let content = line.trim_end_matches(['\n', '\r']);
                let from = leading_marker(content);
                let to = from + before_closing_marker(&content[from..]);
                out.push(&content[from..to], at + from);
                if content.len() < line.len() {
                    // At the `\n` itself: a span ending there covers a whole `\r\n`.
                    out.push("\n", at + line.len() - 1);
                }
                at += line.len();
            }
        }
        BlockKind::Docstring => {
            let prefix = body.find(['"', '\'']).unwrap_or(0);
            let quote = if body[prefix..].starts_with("\"\"\"") || body[prefix..].starts_with("'''") { 3 } else { 1 };
            let inner_start = (prefix + quote).min(body.len());
            let inner_end = body.len().saturating_sub(quote).max(inner_start);
            let inner = &body[inner_start..inner_end];
            let mut at = block.start + inner_start;
            for line in inner.split_inclusive('\n') {
                let content = line.trim_end_matches(['\n', '\r']);
                let trimmed = content.trim_start();
                let indent = content.len() - trimmed.len();
                if !trimmed.starts_with(">>>") && !trimmed.starts_with("...") {
                    out.push(trimmed, at + indent);
                }
                if content.len() < line.len() {
                    // At the `\n` itself: a span ending there covers a whole `\r\n`.
                    out.push("\n", at + line.len() - 1);
                }
                at += line.len();
            }
        }
    }
    out.offsets.push(block.end);
    out
}

/// Line / UTF-16 column of each byte offset in `offsets`, in one pass over
/// `text` (Harper reports rule by rule, not in document order).
fn positions(text: &str, mut offsets: Vec<usize>) -> Vec<(usize, Pos)> {
    offsets.sort_unstable();
    offsets.dedup();
    let mut out = Vec::with_capacity(offsets.len());
    let (mut byte, mut pos) = (0, Pos::new(0, 0));
    for target in offsets {
        for c in text[byte..target].chars() {
            if c == '\n' {
                pos = Pos::new(pos.line + 1, 0);
            } else {
                pos.col += c.len_utf16() as u32;
            }
        }
        byte = target;
        out.push((target, pos));
    }
    out
}

/// The blocks a caller passed that lie in `text`, in document order and not
/// overlapping: others are dropped rather than panicking on a bad slice.
fn sane_blocks(text: &str, blocks: &[Block]) -> Vec<Block> {
    let mut out: Vec<Block> = blocks
        .iter()
        .copied()
        .filter(|b| {
            b.start <= b.end && b.end <= text.len() && text.is_char_boundary(b.start) && text.is_char_boundary(b.end)
        })
        .collect();
    out.sort_by_key(|b| (b.start, b.end));
    let mut end = 0;
    out.retain(|b| {
        let keep = b.start >= end;
        if keep {
            end = b.end;
        }
        keep
    });
    out
}

/// A problem found, its ranges still byte offsets.
struct Found {
    start: usize,
    end: usize,
    fixes: Vec<(usize, usize, String)>,
    rule: String,
    message: String,
    unknown_word: bool,
}

/// The blocks checked: Markdown and plain text in chunks, comments on
/// neighbouring lines joined.
fn merge(text: &str, blocks: &[Block]) -> Vec<Block> {
    let mut merged: Vec<Block> = Vec::new();
    for b in sane_blocks(text, blocks).into_iter().flat_map(|b| match b.kind {
        BlockKind::Markdown | BlockKind::Plain => chunks(text, b),
        _ => vec![b],
    }) {
        match merged.last_mut() {
            // Exactly one line break between them: the next line, not the same one.
            Some(last)
                if last.kind == BlockKind::Comment
                    && b.kind == BlockKind::Comment
                    && text[last.end..b.start].chars().all(char::is_whitespace)
                    && text[last.end..b.start].matches('\n').count() == 1 =>
            {
                last.end = b.end
            }
            _ => merged.push(b),
        }
    }
    merged
}

/// Grammar problems of `blocks` in `text`. Comments on neighbouring lines
/// (consecutive `//` lines) are checked as one text; comments on one line
/// (`/* a */ /* b */`) are not, so no marker between them is taken for text.
/// Blocks outside the text or overlapping another are skipped. `None` when
/// `cancelled` fires.
pub fn check(
    text: &str,
    blocks: &[Block],
    options: &Options,
    cancelled: &dyn Fn() -> bool,
) -> Option<Vec<GrammarProblem>> {
    let merged = merge(text, blocks);
    with_engine(options, |engine| {
        let mut found: Vec<Found> = Vec::new();
        let mut budget = MAX_CHARS;
        for block in merged {
            if cancelled() {
                return None;
            }
            let s = strip(text, block);
            if s.chars.iter().all(|c| c.is_whitespace()) {
                continue;
            }
            // Whole blocks while the budget lasts: one too long for what is left
            // is skipped, and the shorter ones after it are still checked.
            if s.chars.len() > budget {
                continue;
            }
            budget -= s.chars.len();
            let source: String = s.chars.iter().collect();
            let doc = match block.kind {
                BlockKind::Plain => Document::new(&source, &PlainEnglish, engine.dictionary.as_ref()),
                _ => Document::new(&source, &Markdown::new(MarkdownOptions::default()), engine.dictionary.as_ref()),
            };
            for (rule, lints) in engine.group.organized_lints(&doc) {
                for lint in lints {
                    let (cs, ce) = (lint.span.start, lint.span.end.min(s.chars.len()));
                    if cs >= ce {
                        continue;
                    }
                    let (start, end) = (s.offsets[cs], s.offsets[ce - 1] + s.chars[ce - 1].len_utf8());
                    let flagged: String = s.chars[cs..ce].iter().collect();
                    // A span across stripped markers can't be edited in place.
                    let editable = text[start..end] == flagged;
                    let mut fixes: Vec<(usize, usize, String)> = Vec::new();
                    if editable {
                        for suggestion in &lint.suggestions {
                            let (from, to, insert) = match suggestion {
                                Suggestion::ReplaceWith(chars) => (start, end, chars.iter().collect::<String>()),
                                Suggestion::InsertAfter(chars) => (end, end, chars.iter().collect()),
                                Suggestion::Remove => (start, end, String::new()),
                            };
                            if !fixes.iter().any(|f| (f.0, f.1) == (from, to) && f.2.trim_end() == insert.trim_end()) {
                                fixes.push((from, to, insert));
                            }
                        }
                    }
                    let unknown_word = flagged.chars().all(|c| c.is_alphabetic() || c == '\'' || c == '-')
                        && !engine.dictionary.contains_word_str(&flagged);
                    found.push(Found { start, end, fixes, rule: rule.clone(), message: lint.message, unknown_word });
                }
            }
        }
        found.sort_by_key(|f| (f.start, f.end));
        let offsets =
            found.iter().flat_map(|f| [f.start, f.end].into_iter().chain(f.fixes.iter().flat_map(|x| [x.0, x.1])));
        let pos = positions(text, offsets.collect());
        let at = |byte: usize| pos[pos.partition_point(|(b, _)| *b < byte)].1;
        Some(
            found
                .into_iter()
                .map(|f| GrammarProblem {
                    range: Range::new(at(f.start), at(f.end)),
                    text: text[f.start..f.end].replace("\r\n", "\n"),
                    rule: f.rule,
                    message: f.message,
                    fixes: f
                        .fixes
                        .into_iter()
                        .map(|(from, to, text)| GrammarFix { range: Range::new(at(from), at(to)), text })
                        .collect(),
                    unknown_word: f.unknown_word,
                })
                .collect(),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(text: &str, blocks: &[Block]) -> Vec<GrammarProblem> {
        check(text, blocks, &Options::default(), &|| false).unwrap()
    }

    fn whole(text: &str, kind: BlockKind) -> Vec<GrammarProblem> {
        run(text, &[Block { start: 0, end: text.len(), kind }])
    }

    fn slice(text: &str, r: Range) -> &str {
        // Single-line ASCII test texts: UTF-16 columns are byte offsets of the line.
        let line = text.lines().nth(r.start.line as usize).unwrap();
        &line[r.start.col as usize..r.end.col as usize]
    }

    #[test]
    fn plain_text_problems_carry_rule_and_fixes() {
        let text = "This is an test.";
        let found = whole(text, BlockKind::Plain);
        let p = found.iter().find(|p| p.rule == "AnA").expect("AnA reported");
        assert_eq!(p.text, "an");
        assert_eq!(slice(text, p.range), "an");
        assert_eq!(p.fixes[0].text, "a");
        assert_eq!(p.fixes[0].range, p.range);
        assert!(!p.unknown_word, "'an' is a known word");
    }

    #[test]
    fn spelling_is_left_to_typo() {
        assert!(whole("I recieve the file.", BlockKind::Plain).iter().all(|p| p.rule != SPELL_CHECK));
    }

    #[test]
    fn disabled_rules_are_skipped() {
        let text = "This is an test.";
        let options = Options { disabled_rules: vec!["AnA".into()], ..Default::default() };
        let found = check(text, &[Block { start: 0, end: text.len(), kind: BlockKind::Plain }], &options, &|| false);
        assert!(found.unwrap().iter().all(|p| p.rule != "AnA"));
        // The rule is back for the next check without it.
        assert!(whole(text, BlockKind::Plain).iter().any(|p| p.rule == "AnA"));
    }

    #[test]
    fn comment_markers_are_not_text() {
        let text = "fn main() {}\n// This is an test.\n";
        let start = text.find("//").unwrap();
        let found = run(text, &[Block { start, end: text.len() - 1, kind: BlockKind::Comment }]);
        let p = found.iter().find(|p| p.rule == "AnA").expect("AnA reported");
        assert_eq!((p.range.start.line, p.range.start.col), (1, 11));
        assert_eq!(p.fixes[0].text, "a");
    }

    #[test]
    fn markers_are_stripped_per_line() {
        let text = "/**\n * Returns an value.\n */";
        let s = strip(text, Block { start: 0, end: text.len(), kind: BlockKind::Comment });
        let stripped: String = s.chars.iter().collect();
        assert_eq!(stripped, "\nReturns an value.\n");
        assert_eq!(&text[s.offsets[1]..s.offsets[1] + 7], "Returns");
        let text = "# Note -- read this.  -->";
        let s = strip(text, Block { start: 0, end: text.len(), kind: BlockKind::Comment });
        assert_eq!(s.chars.iter().collect::<String>(), "Note -- read this.");
    }

    #[test]
    fn docstrings_skip_quotes_and_doctests() {
        let text = "\"\"\"Load it.\n\n    >>> load()\n    Returns an value.\n    \"\"\"";
        let s = strip(text, Block { start: 0, end: text.len(), kind: BlockKind::Docstring });
        assert_eq!(s.chars.iter().collect::<String>(), "Load it.\n\n\nReturns an value.\n");
    }

    #[test]
    fn neighbouring_line_comments_are_one_text() {
        // Checked apart, "the" ends one line and starts the next: no repetition.
        let text = "// Pass the\n// the value.\n";
        let blocks: Vec<Block> = text
            .match_indices("//")
            .map(|(i, _)| Block { start: i, end: i + text[i..].find('\n').unwrap(), kind: BlockKind::Comment })
            .collect();
        let found = run(text, &blocks);
        let p = found.iter().find(|p| p.rule.contains("Repeat") || p.message.contains("repeat"));
        let p = p.expect("repetition across lines reported");
        // The repeated words sit on two lines, around a marker: no in-place fix,
        // and the text is the document's, so the editor finds the problem.
        assert!(p.fixes.is_empty(), "{p:?}");
        assert_eq!(p.text, "the\n// the");
    }

    #[test]
    fn markdown_code_is_skipped() {
        assert!(whole("Text.\n\n```\nThis is an test.\n```\n", BlockKind::Markdown).is_empty());
    }

    #[test]
    fn rules_list_names_and_descriptions() {
        let rules = rules();
        assert!(rules.iter().any(|r| r.name == "AnA" && !r.description.is_empty()));
        assert!(rules.iter().all(|r| r.name != SPELL_CHECK));
    }

    #[test]
    fn cancelled_check_returns_none() {
        let text = "This is an test.";
        assert!(
            check(text, &[Block { start: 0, end: text.len(), kind: BlockKind::Plain }], &Options::default(), &|| true)
                .is_none()
        );
    }

    #[test]
    fn long_texts_are_checked_up_to_the_budget() {
        let paragraph = "This is an test.\n\n";
        let text = paragraph.repeat(MAX_CHARS / paragraph.len() * 2);
        let found = whole(&text, BlockKind::Markdown);
        let ana: Vec<u32> = found.iter().filter(|p| p.rule == "AnA").map(|p| p.range.start.line).collect();
        // The first paragraphs are checked, at most the budget's worth of text.
        assert_eq!(ana[0], 0);
        assert!(ana.len() * paragraph.len() <= MAX_CHARS, "{} found", ana.len());
        assert!(ana.len() * paragraph.len() > MAX_CHARS * 9 / 10, "{} found", ana.len());
    }

    #[test]
    fn chunks_keep_fenced_code_whole() {
        let code = format!("```\n{}\n```\n", "let x = 1;\n\n".repeat(600));
        let text = format!("{}{code}This is an test.\n", "Words here.\n\n".repeat(400));
        let blocks = chunks(&text, Block { start: 0, end: text.len(), kind: BlockKind::Markdown });
        assert!(blocks.len() > 1);
        assert!(blocks.windows(2).all(|w| w[0].end == w[1].start));
        let fence = text.find("```").unwrap();
        let close = text.rfind("```").unwrap();
        assert!(blocks.iter().any(|b| b.start <= fence && close < b.end), "the code block is in one piece");
        assert!(whole(&text, BlockKind::Markdown).iter().any(|p| p.rule == "AnA"));
    }

    #[test]
    fn crlf_problems_use_the_editors_line_breaks() {
        let text = "// Pass the\r\n// the value.\r\n";
        let blocks: Vec<Block> = text
            .match_indices("//")
            .map(|(i, _)| Block { start: i, end: i + text[i..].find('\r').unwrap(), kind: BlockKind::Comment })
            .collect();
        let found = run(text, &blocks);
        let p = found.iter().find(|p| p.message.contains("repeat")).expect("repetition reported");
        assert_eq!(p.text, "the\n// the");
    }

    #[test]
    fn engines_for_other_word_lists_are_kept() {
        let text = "This is an test.";
        let blocks = [Block { start: 0, end: text.len(), kind: BlockKind::Plain }];
        let a = Options { words: vec!["zorblax".into()], ..Default::default() };
        let b = Options { words: vec!["quuxify".into()], ..Default::default() };
        check(text, &blocks, &a, &|| false).unwrap();
        check(text, &blocks, &b, &|| false).unwrap();
        let keys: Vec<Vec<String>> = ENGINES.lock().iter().map(|(k, _)| k.1.clone()).collect();
        assert!(keys.contains(&vec!["zorblax".to_string()]) && keys.contains(&vec!["quuxify".to_string()]));
        assert!(ENGINES.lock().len() <= MAX_ENGINES);
        // The settings page's rule list reuses an engine.
        let before = ENGINES.lock().len();
        assert!(!rules().is_empty());
        assert_eq!(ENGINES.lock().len(), before);
    }

    fn comment(text: &str, needle: &str) -> Block {
        let start = text.find(needle).unwrap();
        Block { start, end: start + needle.len(), kind: BlockKind::Comment }
    }

    #[test]
    fn comments_on_one_line_are_not_joined() {
        // Joined, `*/ /*` would be checked (and fixed) as text.
        let text = "/* This is an test. */ /* Fine. */\n";
        let blocks = [comment(text, "/* This is an test. */"), comment(text, "/* Fine. */")];
        assert_eq!(merge(text, &blocks).len(), 2);
        for p in run(text, &blocks) {
            assert!(!p.text.contains("*/") && !p.text.contains("/*"), "{p:?}");
            for f in &p.fixes {
                let (a, b) = (f.range.start.col as usize, f.range.end.col as usize);
                assert!(!text[a..b].contains('/'), "a fix reaches a marker: {p:?}");
            }
        }
        // On neighbouring lines they are one text; a blank line between keeps them apart.
        let text = "// one\n// two\n\n// three\n";
        let blocks = [comment(text, "// one"), comment(text, "// two"), comment(text, "// three")];
        let merged = merge(text, &blocks);
        assert_eq!(merged.len(), 2);
        assert_eq!(&text[merged[0].start..merged[0].end], "// one\n// two");
    }

    #[test]
    fn bad_blocks_are_skipped_not_a_panic() {
        let text = "This is an test. Ünïcode here.";
        let len = text.len();
        let u = text.find('Ü').unwrap();
        let blocks = [
            Block { start: 10, end: 5, kind: BlockKind::Plain },      // reversed
            Block { start: 0, end: len + 5, kind: BlockKind::Plain }, // past the end
            Block { start: u + 1, end: len, kind: BlockKind::Plain }, // inside a character
            Block { start: 5, end: 16, kind: BlockKind::Comment },    // out of order
            Block { start: 0, end: 16, kind: BlockKind::Plain },      // overlaps the next
            Block { start: 8, end: len, kind: BlockKind::Plain },
        ];
        let found = check(text, &blocks, &Options::default(), &|| false).expect("checked");
        assert!(found.iter().any(|p| p.rule == "AnA"));
        // Sorted, the first (0..16) overlaps both later ones, which are dropped.
        assert_eq!(sane_blocks(text, &blocks), [Block { start: 0, end: 16, kind: BlockKind::Plain }]);
    }

    #[test]
    fn unknown_rule_names_in_the_settings_are_ignored() {
        let text = "This is an test.";
        let options =
            Options { disabled_rules: vec!["NoSuchRule".into(), String::new(), "AnA".into()], ..Default::default() };
        let found = check(text, &[Block { start: 0, end: text.len(), kind: BlockKind::Plain }], &options, &|| false);
        assert!(found.unwrap().iter().all(|p| p.rule != "AnA"));
        // Blank words from the settings do not reach the dictionary.
        let options = Options { words: vec![String::new(), "  ".into()], ..Default::default() };
        assert!(
            check(text, &[Block { start: 0, end: text.len(), kind: BlockKind::Plain }], &options, &|| false)
                .unwrap()
                .iter()
                .any(|p| p.rule == "AnA")
        );
    }

    #[test]
    fn a_block_over_the_budget_is_skipped_and_later_ones_checked() {
        let long = format!("// {}\n", "Some words in a sentence here. ".repeat(MAX_CHARS / 20));
        let text = format!("{long}fn a() {{}}\n// This is an test.\n");
        assert!(long.len() > MAX_CHARS);
        let blocks = [comment(&text, long.trim_end()), comment(&text, "// This is an test.")];
        let found = run(&text, &blocks);
        assert_eq!(found.iter().filter(|p| p.rule == "AnA").map(|p| p.range.start.line).collect::<Vec<_>>(), [2]);
    }

    #[test]
    fn crlf_line_breaks_map_to_the_whole_break() {
        let text = "// one\r\n// two";
        let s = strip(text, Block { start: 0, end: text.len(), kind: BlockKind::Comment });
        let nl = s.chars.iter().position(|c| *c == '\n').unwrap();
        // The stripped `\n` stands at the document's `\n`, so a span ending
        // there takes the `\r` before it too, never a bare `\r`.
        assert_eq!(&text[s.offsets[nl]..s.offsets[nl] + 1], "\n");
    }

    #[test]
    fn positions_count_utf16_and_lines() {
        let text = "a😀b\nc\r\nd";
        let pos = positions(text, vec![text.len(), 0, text.find('b').unwrap(), text.find('d').unwrap()]);
        let cols: Vec<(u32, u32)> = pos.iter().map(|(_, p)| (p.line, p.col)).collect();
        assert_eq!(cols, [(0, 0), (0, 3), (2, 0), (2, 1)]);
    }
}

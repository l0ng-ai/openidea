//! Tree-sitter driven structure: outline, folding, symbol tags, selection ranges, highlighting.

mod bundler_aliases;
mod cache;
mod cfml;
mod configuration;
mod external;
mod folding;
mod grammars;
mod highlight;
mod inheritance;
pub(crate) mod lines;
mod literals;
mod outline;
mod php_align;
mod property_keys;
mod pydantic_field;
mod python_exports;
mod python_facts;
mod python_fixtures;
mod python_imports;
mod python_mentions;
mod rearrange;
mod rst;
mod scala;
mod selection;
mod sfc;
mod unity_yaml;
mod vue;
mod web;

use crate::{FoldRange, LanguageConfig, LanguageRegistry, ScriptRegion, SymbolTag, shader_languages, ui_toolkit};
pub use bundler_aliases::{bundler_additional_data, bundler_aliases};
pub use cache::{MAX_CACHED_TREES, SyntaxCache, SyntaxCacheStats};
pub use configuration::{ConfigurationKey, maven_placeholders};
pub use external::{ExternalFold, ExternalSymbol, ExternalSyntax, ExternalToken, set_external_syntax};
use grammars::{SPECS, Spec};
pub use highlight::{SyntaxHighlightKind, SyntaxHighlights};
use ide_core::{LanguageId, OutlineItem, Pos, Range};
pub use inheritance::ClassBases;
pub use lines::{shift_pos, shift_range};
pub use literals::{Literal, LiteralKind, SpellingKind, SpellingRegion};
pub use outline::{merge_flavors, merge_impl_traits, merge_kinds, merge_visibility};
pub use php_align::PhpAlignment;
pub use property_keys::PropertyKey;
pub use pydantic_field::{
    PydanticBaseRef, PydanticClassInfo, PydanticFieldDecl, PydanticModule, PythonCallTarget, parse_pydantic_module,
    python_call_targets,
};
pub use python_facts::{
    MethodBody, PythonClassFacts, PythonFacts, PythonMethodFacts, PythonShadowing, PythonSuppression,
};
pub use python_fixtures::{
    PytestFixture, PytestFixtureSlot, PytestFixtureUse, PytestFixtureUseKind, PytestImport, PytestModule,
    resolve_fixture, visible_fixtures,
};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use tree_sitter::{Language, Parser, Tree};
pub use vue::{VueComponentImport, VueRefAccess, VueRefElement};
pub use web::{CSS_CLASS, CSS_ID, CSS_VARIABLE, FileReference, WebReference, WebReferenceKind};

/// Texts larger than this are not parsed (minified bundles, generated dumps).
pub const MAX_PARSE_BYTES: usize = 16 * 1024 * 1024;

/// Tree-sitter driven analysis. Parsers are pooled per thread; trees for open
/// documents are cached and incrementally re-parsed by `ide-language` users.
pub struct Syntax {
    grammars: Vec<Grammar>,
    /// Language id (and grammar name) -> index into `grammars`.
    by_lang: HashMap<String, usize>,
    comments: HashMap<String, folding::CommentTokens>,
    /// Languages whose files are also highlighted by the languages embedded in them.
    injecting: HashSet<String>,
}

pub(crate) struct Grammar {
    pub(crate) spec: &'static Spec,
    pub(crate) language: Language,
    outline: OnceLock<Option<outline::OutlineQuery>>,
    highlights: OnceLock<Option<highlight::HighlightQuery>>,
    injections: OnceLock<Option<highlight::InjectionQuery>>,
    embedded: OnceLock<Option<highlight::HighlightQuery>>,
    kinds: OnceLock<folding::KindTable>,
}

impl Grammar {
    fn kinds(&self) -> &folding::KindTable {
        self.kinds.get_or_init(|| folding::KindTable::new(self.spec, &self.language))
    }

    fn outline_query(&self) -> Option<&outline::OutlineQuery> {
        self.outline
            .get_or_init(|| match outline::OutlineQuery::new(&self.language, self.spec.outline) {
                Ok(q) => Some(q),
                Err(e) => {
                    tracing::error!("outline query for {} is invalid: {e}", self.spec.name);
                    None
                }
            })
            .as_ref()
    }

    /// The query that highlights this grammar's code inside another language's file: its own
    /// highlights, else the ones kept for embedded code.
    fn embedded_query(&self) -> Option<&highlight::HighlightQuery> {
        self.highlight_query().or_else(|| {
            self.embedded
                .get_or_init(|| {
                    let h = grammars::embedded_highlights(self.spec.name)?;
                    highlight::HighlightQuery::new(&self.language, self.spec.name, h.query, h.first_wins)
                        .inspect_err(|e| tracing::error!("embedded highlights for {} are invalid: {e}", self.spec.name))
                        .ok()
                })
                .as_ref()
        })
    }

    fn injection_query(&self) -> Option<&highlight::InjectionQuery> {
        self.injections
            .get_or_init(|| {
                let source = grammars::injections(self.spec.name)?;
                highlight::InjectionQuery::new(&self.language, source)
                    .inspect_err(|e| tracing::error!("injections query for {} is invalid: {e}", self.spec.name))
                    .ok()
            })
            .as_ref()
    }

    fn highlight_query(&self) -> Option<&highlight::HighlightQuery> {
        self.highlights
            .get_or_init(|| {
                let h = self.spec.highlights.as_ref()?;
                highlight::HighlightQuery::new(&self.language, self.spec.name, h.query, h.first_wins)
                    .inspect_err(|e| tracing::error!("highlights query for {} is invalid: {e}", self.spec.name))
                    .ok()
            })
            .as_ref()
    }
}

thread_local! {
    static PARSER: RefCell<Parser> = RefCell::new(Parser::new());
}

impl Syntax {
    /// Maps the built-in language definitions onto the bundled grammars.
    pub fn new() -> Self {
        let configs = LanguageRegistry::load(None).map(|r| r.all()).unwrap_or_default();
        Self::with_languages(&configs)
    }

    /// Maps `languages` (by their `tree-sitter` field) onto the bundled grammars.
    /// Grammar names are always accepted as language ids too.
    pub fn with_languages(languages: &[LanguageConfig]) -> Self {
        let grammars: Vec<Grammar> = SPECS
            .iter()
            .map(|spec| Grammar {
                spec,
                language: Language::new(spec.language),
                outline: OnceLock::new(),
                highlights: OnceLock::new(),
                injections: OnceLock::new(),
                embedded: OnceLock::new(),
                kinds: OnceLock::new(),
            })
            .collect();
        let mut by_lang: HashMap<String, usize> =
            grammars.iter().enumerate().map(|(i, g)| (g.spec.name.to_owned(), i)).collect();
        for cfg in languages {
            if let Some(name) = cfg.tree_sitter.as_deref() {
                match grammars.iter().position(|g| g.spec.name == name) {
                    Some(i) => {
                        by_lang.insert(cfg.id.as_str().to_owned(), i);
                    }
                    None => tracing::debug!("language {}: tree-sitter grammar {name} is not bundled", cfg.id),
                }
            }
        }
        let mut comments = HashMap::new();
        for cfg in languages {
            comments.insert(cfg.id.as_str().to_owned(), folding::CommentTokens::from(cfg));
            if let Some(name) = &cfg.tree_sitter {
                comments.entry(name.clone()).or_insert_with(|| folding::CommentTokens::from(cfg));
            }
        }
        let injecting = languages.iter().filter(|cfg| cfg.injections).map(|cfg| cfg.id.as_str().to_owned()).collect();
        Self { grammars, by_lang, comments, injecting }
    }

    /// Names of the bundled grammars (valid values for `tree-sitter = "..."`).
    pub fn grammar_names() -> impl Iterator<Item = &'static str> {
        SPECS.iter().map(|s| s.name)
    }

    /// Changes whenever extraction output may change (this crate's sources,
    /// queries, language definitions, tree-sitter crate versions; see
    /// `build.rs`); persistent caches of [`Syntax::tags`] key on it.
    pub fn fingerprint(&self) -> String {
        env!("SYNTAX_SOURCE_HASH").to_owned()
    }

    /// Whether a tree-sitter grammar is bundled for this language.
    pub fn supports(&self, lang: &LanguageId) -> bool {
        self.by_lang.contains_key(lang.as_str())
    }

    /// Whether [`Syntax::tags`] can return anything for this language (data
    /// formats such as JSON only have an outline). Lets indexers skip parsing.
    pub fn has_symbols(&self, lang: &LanguageId) -> bool {
        self.web_grammar(lang).is_some()
            || self.grammar(lang).and_then(Grammar::outline_query).is_some_and(|q| q.has_tags)
    }

    pub fn outline(&self, lang: &LanguageId, text: &str) -> Vec<OutlineItem> {
        // HTML containers (Vue SFC / Svelte / JSP have no grammar of their own;
        // HTML itself parses alike): HTML outline with each inline `<script>`'s
        // TS/JS declarations nested under its entry, in document coordinates.
        if let Some(items) = self.web_outline(lang, text) {
            return items;
        }
        self.analyze(lang, text, |g, tree, text| {
            let query = g.outline_query()?;
            Some(outline::outline_nested(g, query, tree, text, &|region_lang, region_text| {
                self.outline(region_lang, region_text)
            }))
        })
        .or_else(|| external::outline(lang, text))
        .or_else(|| self.builtin_outline(lang, text))
        .unwrap_or_default()
    }

    /// Outline for languages without a grammar that have a built-in parser.
    fn builtin_outline(&self, lang: &LanguageId, text: &str) -> Option<Vec<OutlineItem>> {
        if text.len() > MAX_PARSE_BYTES {
            return None;
        }
        match lang.as_str() {
            "restructuredtext" => Some(rst::outline(text)),
            "shaderlab" | "hlsl" => Some(shader_languages::outline(lang.as_str(), text)),
            "uss" => Some(ui_toolkit::outline("uss", text)),
            "unity-yaml" => Some(unity_yaml::outline(text)),
            _ => None,
        }
    }

    /// Highlighting for languages without a grammar that have a built-in parser.
    fn builtin_highlights(&self, lang: &LanguageId, text: &str) -> Option<Vec<u32>> {
        if text.len() > MAX_PARSE_BYTES {
            return None;
        }
        match lang.as_str() {
            "unity-yaml" => Some(unity_yaml::highlights(text)),
            _ => None,
        }
    }

    /// Outline of an HTML container document (html, vue, svelte, jsp): `None`
    /// for every other language, CSS containers included.
    pub(crate) fn web_outline(&self, lang: &LanguageId, text: &str) -> Option<Vec<OutlineItem>> {
        let g = self.web_grammar(lang)?;
        if g.spec.name != "html" || text.len() > MAX_PARSE_BYTES {
            return None;
        }
        let tree = parse(&g.language, text, None)?;
        let query = g.outline_query()?;
        Some(outline::outline_nested(g, query, &tree, text, &|region_lang, region_text| {
            self.outline(region_lang, region_text)
        }))
    }

    pub fn folding(&self, lang: &LanguageId, text: &str) -> Vec<FoldRange> {
        self.web_folding(lang, text)
            .or_else(|| self.analyze(lang, text, |g, tree, text| Some(self.folding_with_scripts(g, tree, text, lang))))
            .unwrap_or_else(|| self.custom_folding(lang, text))
    }

    pub(crate) fn web_folding(&self, lang: &LanguageId, text: &str) -> Option<Vec<FoldRange>> {
        let g = self.web_grammar(lang)?;
        if g.spec.name != "html" || text.len() > MAX_PARSE_BYTES {
            return None;
        }
        let tree = parse(&g.language, text, None)?;
        Some(self.folding_with_scripts(g, &tree, text, lang))
    }

    fn folding_with_scripts(&self, g: &Grammar, tree: &Tree, text: &str, lang: &LanguageId) -> Vec<FoldRange> {
        let mut folds = folding::folding(g.spec, g.kinds(), tree, text, self.comment_tokens(lang));
        let regions = match g.spec.name {
            "html" => sfc::script_regions(tree, text),
            "cfml" => cfml::script_regions(tree, text),
            _ => Vec::new(),
        };
        if !regions.is_empty() {
            let lines = lines::LineIndex::new(text);
            for region in regions {
                let base_line = lines.line_of(region.base) as u32;
                folds.extend(self.folding(&region.language, &region.text).into_iter().map(|mut fold| {
                    fold.start_line += base_line;
                    fold.end_line += base_line;
                    fold
                }));
            }
            folds.sort_by(|a, b| a.start_line.cmp(&b.start_line).then(b.end_line.cmp(&a.end_line)));
            folds.dedup_by_key(|f| f.start_line);
        }
        folds
    }

    fn comment_tokens(&self, lang: &LanguageId) -> &folding::CommentTokens {
        static EMPTY: OnceLock<folding::CommentTokens> = OnceLock::new();
        self.comments.get(lang.as_str()).unwrap_or_else(|| EMPTY.get_or_init(Default::default))
    }

    fn custom_folding(&self, lang: &LanguageId, text: &str) -> Vec<FoldRange> {
        if text.len() > MAX_PARSE_BYTES {
            return Vec::new();
        }
        folding::custom_folding(text, self.comment_tokens(lang))
    }

    pub fn tags(&self, lang: &LanguageId, text: &str) -> Vec<SymbolTag> {
        let mut tags = self
            .analyze(lang, text, |g, tree, text| {
                let query = g.outline_query()?;
                let mut tags = outline::tags(g, query, tree, text);
                if g.spec.name == "cfml" {
                    tags.extend(self.script_tags(tree, text));
                }
                Some(tags)
            })
            .unwrap_or_default();
        tags.extend(self.web_definitions(lang, text));
        tags
    }

    /// The highlight triples of `tree`, with the languages embedded in the document when `lang`
    /// opted in to injections.
    pub(crate) fn highlight_data(&self, lang: &LanguageId, g: &Grammar, tree: &Tree, text: &str) -> Option<Vec<u32>> {
        let query = g.highlight_query()?;
        let layers =
            if self.injecting.contains(lang.as_str()) { self.injected_layers(g, tree, text) } else { Vec::new() };
        Some(highlight::highlights(query, tree, text, &layers))
    }

    /// One layer per bundled language the document embeds (one level: injected trees are not
    /// searched for injections). Languages that are not bundled, or have no highlights query, are skipped.
    fn injected_layers(&self, g: &Grammar, tree: &Tree, text: &str) -> Vec<highlight::Layer<'_>> {
        let Some(injections) = g.injection_query() else { return Vec::new() };
        let mut by_language: Vec<(&Grammar, Vec<std::ops::Range<usize>>)> = Vec::new();
        for injection in injections.injections(tree, text) {
            let Some(target) = self.by_lang.get(&injection.language).map(|&i| &self.grammars[i]) else { continue };
            if target.embedded_query().is_none() {
                continue;
            }
            match by_language.iter_mut().find(|(known, _)| std::ptr::eq(*known, target)) {
                Some((_, ranges)) => ranges.push(injection.range),
                None => by_language.push((target, vec![injection.range])),
            }
        }
        by_language
            .into_iter()
            .filter_map(|(target, ranges)| {
                let query = target.embedded_query()?;
                let tree = parse_ranges(&target.language, text, &ranges)?;
                Some(highlight::Layer { query, tree })
            })
            .collect()
    }

    /// `[from, to]` UTF-16 offset pairs, flattened, of the parts of `text` written in a script
    /// language inside a document of another (CFScript in a CFML page). Where a language's
    /// comment tokens differ between them, the editor asks which applies at a position.
    pub fn script_ranges(&self, lang: &LanguageId, text: &str) -> Vec<u32> {
        self.analyze(lang, text, |g, tree, text| Some(script_ranges_of(g, tree, text))).unwrap_or_default()
    }

    /// Tags of the `<cfscript>` blocks and script-style components of a CFML document, in
    /// document coordinates.
    fn script_tags(&self, tree: &Tree, text: &str) -> Vec<SymbolTag> {
        let lines = lines::LineIndex::new(text);
        let mut tags = Vec::new();
        for region in cfml::script_regions(tree, text) {
            let base = lines.pos(region.base);
            tags.extend(self.tags(&region.language, &region.text).into_iter().map(|mut tag| {
                tag.range = shift_range(tag.range, base);
                tag
            }));
        }
        tags
    }

    /// The grammar web features parse `lang` with: its own for HTML and CSS, the
    /// CSS grammar for SCSS / Less (selectors and custom properties parse alike),
    /// HTML for Vue / Svelte single-file components and JSP pages.
    fn web_grammar(&self, lang: &LanguageId) -> Option<&Grammar> {
        let name = match lang.as_str() {
            "scss" | "less" => "css",
            "vue" | "svelte" | "jsp" => "html",
            _ => self.grammar(lang).map(|g| g.spec.name)?,
        };
        web::is_web_grammar(name).then(|| self.grammar(&LanguageId::new(name))).flatten()
    }

    fn with_web_tree<R>(
        &self,
        lang: &LanguageId,
        text: &str,
        f: impl FnOnce(&Grammar, Option<&Grammar>, &Tree) -> R,
    ) -> Option<R> {
        let g = self.web_grammar(lang)?;
        if text.len() > MAX_PARSE_BYTES {
            return None;
        }
        let tree = parse(&g.language, text, None)?;
        Some(f(g, self.grammar(&LanguageId::new("css")), &tree))
    }

    /// CSS class (`.card`), id (`#main`) and custom property (`--accent`)
    /// definitions of a stylesheet or of the `<style>` elements of a document.
    pub fn web_definitions(&self, lang: &LanguageId, text: &str) -> Vec<SymbolTag> {
        self.with_web_tree(lang, text, |g, css, tree| web::definitions(g, css, tree, text)).unwrap_or_default()
    }

    /// The `class` / `id` / `href="#…"` / `var(--…)` reference at `pos`.
    pub fn web_reference_at(&self, lang: &LanguageId, text: &str, pos: Pos) -> Option<WebReference> {
        self.with_web_tree(lang, text, |g, css, tree| web::reference_at(g, css, tree, text, pos)).flatten()
    }

    /// File paths written in an HTML document or stylesheet (`href`, `src`, `srcset`, `url()`, `@import`).
    pub fn web_file_references(&self, lang: &LanguageId, text: &str) -> Vec<FileReference> {
        self.with_web_tree(lang, text, |g, css, tree| web::file_references(g, css, tree, text)).unwrap_or_default()
    }

    /// Value ranges of the `id="name"` / `name="name"` attributes in an HTML document.
    pub fn web_anchors(&self, lang: &LanguageId, text: &str, name: &str) -> Vec<Range> {
        self.with_web_tree(lang, text, |_, _, tree| web::anchors(tree, text, name)).unwrap_or_default()
    }

    /// Inline TS/JS `<script>` regions of a Vue SFC / HTML document, in
    /// document order. Empty for other languages or non-JavaScript blocks.
    pub fn script_regions(&self, lang: &LanguageId, text: &str) -> Vec<ScriptRegion> {
        self.with_web_tree(lang, text, |_g, _css, tree| sfc::script_regions(tree, text)).unwrap_or_default()
    }

    /// [`Self::script_regions`] of an already parsed document (`ParsedTree`
    /// lends the tree and text) — the cache-aware way for other crates, which
    /// reuses a cached incremental HTML tree instead of parsing again.
    pub fn script_regions_of(tree: &Tree, text: &str) -> Vec<ScriptRegion> {
        sfc::script_regions(tree, text)
    }

    /// Highlighting from the grammar's own query, a plugin's syntax provider, or the
    /// built-in parser for languages without a grammar; `None` without any of them.
    pub fn highlights(&self, lang: &LanguageId, text: &str) -> Option<SyntaxHighlights> {
        self.analyze(lang, text, |g, tree, text| self.highlight_data(lang, g, tree, text))
            .or_else(|| external::highlights(lang, text))
            .or_else(|| self.builtin_highlights(lang, text))
            .map(SyntaxHighlights::new)
    }

    /// Comments and string literals of `text` (byte ranges, document order);
    /// `None` without a grammar for `lang` or for texts too large to parse.
    pub fn literals(&self, lang: &LanguageId, text: &str) -> Option<Vec<Literal>> {
        self.analyze(lang, text, |_, tree, _| Some(literals::literals(tree)))
    }

    /// Comments, string literals and declared names (byte ranges, document
    /// order) for the Typo inspection; `None` like [`Self::literals`].
    pub fn spelling_regions(&self, lang: &LanguageId, text: &str) -> Option<Vec<SpellingRegion>> {
        self.analyze(lang, text, |g, tree, text| literals::spelling_regions(g.spec.name, tree, text, &|| false).ok())
    }

    /// Syntax-aware selection ranges for IDEA "Extend Selection" (⌥↑), innermost first.
    pub fn selection_ranges(&self, lang: &LanguageId, text: &str, offset_utf16: u32) -> Vec<Range> {
        match self.analyze(lang, text, |_, tree, text| Some(selection::selection_ranges(tree, text, offset_utf16))) {
            Some(ranges) => ranges,
            None => selection::plain_selection_ranges(text, offset_utf16),
        }
    }

    /// Name of the bundled grammar used for `lang`, if any.
    pub fn grammar_name(&self, lang: &LanguageId) -> Option<&'static str> {
        self.grammar(lang).map(|g| g.spec.name)
    }

    /// Name of the grammar web features parse `lang` with (html for Vue SFC /
    /// Svelte / JSP, css for SCSS / Less); `None` when `lang` has its own
    /// grammar or no web features. Lets other crates recognize containers.
    pub fn web_grammar_name(&self, lang: &LanguageId) -> Option<&'static str> {
        self.web_grammar(lang).map(|g| g.spec.name)
    }

    /// Grammar name and tree-sitter language for `lang`, for engines that parse
    /// on their own (structural search patterns).
    pub fn ts_language(&self, lang: &LanguageId) -> Option<(&'static str, Language)> {
        self.grammar(lang).map(|g| (g.spec.name, g.language.clone()))
    }

    /// Parses `text` from scratch (cancellable) and lends the tree to `f`.
    /// Prefer [`SyntaxCache::with_parsed`] for open documents.
    pub fn with_parsed<R>(
        &self,
        lang: &LanguageId,
        text: &str,
        cancelled: &dyn Fn() -> bool,
        f: impl FnOnce(ParsedTree<'_>) -> R,
    ) -> Result<R, TreeError> {
        let g = self.grammar(lang).ok_or(TreeError::Unsupported)?;
        if text.len() > MAX_PARSE_BYTES {
            return Err(TreeError::TooLarge);
        }
        let tree = parse_cancellable(&g.language, text, None, cancelled)?;
        Ok(f(ParsedTree { grammar: g.spec.name, language: &g.language, tree: &tree, text }))
    }

    /// Parses `text` with the grammar for `lang` and returns the tree's S-expression
    /// (debugging aid for writing queries).
    pub fn debug_tree(&self, lang: &LanguageId, text: &str) -> Option<String> {
        self.analyze(lang, text, |_, tree, _| Some(tree.root_node().to_sexp()))
    }

    fn grammar(&self, lang: &LanguageId) -> Option<&Grammar> {
        self.by_lang.get(lang.as_str()).map(|&i| &self.grammars[i])
    }

    fn analyze<R>(
        &self,
        lang: &LanguageId,
        text: &str,
        f: impl FnOnce(&Grammar, &Tree, &str) -> Option<R>,
    ) -> Option<R> {
        let g = self.grammar(lang)?;
        if text.len() > MAX_PARSE_BYTES {
            return None;
        }
        let tree = parse(&g.language, text, None)?;
        f(g, &tree, text)
    }
}

impl Default for Syntax {
    fn default() -> Self {
        Self::new()
    }
}

/// Parses `text`; `old` (already `edit`ed to match `text`) makes it incremental.
fn parse(language: &Language, text: &str, old: Option<&Tree>) -> Option<Tree> {
    parse_cancellable(language, text, old, &|| false).ok()
}

/// [`Syntax::script_ranges`] of an already parsed document.
pub(crate) fn script_ranges_of(g: &Grammar, tree: &Tree, text: &str) -> Vec<u32> {
    if g.spec.name != "cfml" {
        return Vec::new();
    }
    let lines = lines::LineIndex::new(text);
    cfml::script_regions(tree, text)
        .into_iter()
        .flat_map(|region| [lines.utf16_at(region.base) as u32, lines.utf16_at(region.base + region.text.len()) as u32])
        .collect()
}

/// Parses only `ranges` of `text` (byte ranges, in any order); positions stay those of the whole text.
fn parse_ranges(language: &Language, text: &str, ranges: &[std::ops::Range<usize>]) -> Option<Tree> {
    let mut sorted: Vec<std::ops::Range<usize>> = ranges.to_vec();
    sorted.sort_by_key(|r| r.start);
    let mut merged: Vec<std::ops::Range<usize>> = Vec::new();
    for range in sorted {
        match merged.last_mut() {
            Some(last) if range.start <= last.end => last.end = last.end.max(range.end),
            _ => merged.push(range),
        }
    }
    let line_starts: Vec<usize> =
        std::iter::once(0).chain(text.bytes().enumerate().filter(|(_, b)| *b == b'\n').map(|(i, _)| i + 1)).collect();
    let point = |byte: usize| {
        let row = line_starts.partition_point(|&start| start <= byte) - 1;
        tree_sitter::Point { row, column: byte - line_starts[row] }
    };
    let included: Vec<tree_sitter::Range> = merged
        .iter()
        .map(|r| tree_sitter::Range {
            start_byte: r.start,
            end_byte: r.end,
            start_point: point(r.start),
            end_point: point(r.end),
        })
        .collect();
    PARSER.with(|p| {
        let mut parser = p.borrow_mut();
        let tree = parser
            .set_language(language)
            .ok()
            .and_then(|()| parser.set_included_ranges(&included).ok())
            .and_then(|()| parser.parse(text, None));
        // The parser is pooled: the next parse must see the whole text.
        let _ = parser.set_included_ranges(&[]);
        parser.reset();
        tree
    })
}

/// [`parse`] that gives up once `cancelled` returns true (polled while parsing).
fn parse_cancellable(
    language: &Language,
    text: &str,
    old: Option<&Tree>,
    cancelled: &dyn Fn() -> bool,
) -> Result<Tree, TreeError> {
    PARSER.with(|p| {
        let mut parser = p.borrow_mut();
        if let Err(e) = parser.set_language(language) {
            tracing::error!("incompatible tree-sitter grammar: {e}");
            return Err(TreeError::Unsupported);
        }
        let bytes = text.as_bytes();
        let mut read = |i: usize, _: tree_sitter::Point| bytes.get(i..).unwrap_or_default();
        let mut progress = |_: &tree_sitter::ParseState| cancelled();
        let options = tree_sitter::ParseOptions::new().progress_callback(&mut progress);
        let tree = parser.parse_with_options(&mut read, old, Some(options));
        if tree.is_none() {
            parser.reset();
        }
        tree.ok_or(if cancelled() { TreeError::Cancelled } else { TreeError::Unsupported })
    })
}

/// Why no tree is available for a text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TreeError {
    /// No bundled grammar for the language.
    Unsupported,
    /// The text exceeds [`MAX_PARSE_BYTES`].
    TooLarge,
    Cancelled,
}

/// A syntax tree for one text snapshot, lent to analysis crates (`ide-syntax`).
pub struct ParsedTree<'a> {
    /// Bundled grammar name (as in `tree-sitter = "<name>"`).
    pub grammar: &'static str,
    pub language: &'a Language,
    pub tree: &'a Tree,
    pub text: &'a str,
}

#[cfg(test)]
mod tests;

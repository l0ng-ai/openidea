//! Syntax highlighting from a grammar's own `highlights.scm`, for languages the
//! UI has no CodeMirror mode for.
//!
//! Capture names follow the nvim-treesitter / Zed conventions (`@keyword`,
//! `@string.special.symbol`, ...) and are folded into [`SyntaxHighlightKind`] by
//! their longest known dotted prefix. Overlaps resolve the way those editors
//! do: a smaller node wins over the node containing it, and for the same node
//! the later pattern wins (the first one for tree-sitter CLI style queries). `@embedded` (string interpolation) clears the
//! surrounding colour. Besides tree-sitter's own text predicates, nvim's
//! `#lua-match?` is understood; patterns with other predicates never match.

use super::lines::LineIndex;
use serde::{Deserialize, Serialize};
use specta::Type;
use tree_sitter::{Language, Query, QueryCursor, QueryMatch, QueryPredicateArg, StreamingIterator, Tree};

/// Highlight classes sent to the UI, which maps each onto a Lezer tag.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SyntaxHighlightKind {
    Keyword,
    String,
    StringSpecial,
    Escape,
    Regexp,
    Atom,
    Number,
    Constant,
    Comment,
    DocComment,
    Function,
    FunctionCall,
    Builtin,
    Type,
    Namespace,
    Variable,
    SelfVariable,
    Property,
    Attribute,
    Macro,
    Label,
    Tag,
    Operator,
    Punctuation,
    Parameter,
    /// A shell command name (`pgrep`, a script's own function).
    Command,
    /// A class declaration's name (Scala class).
    Class,
    /// A trait declaration's name (Scala trait).
    Trait,
    /// An object declaration's name (Scala object).
    Object,
    /// An enum declaration's name (Scala enum).
    Enum,
    /// An enum case's name (Scala enum entry).
    EnumEntry,
    /// A type alias' name (Scala `type Alias = …`).
    TypeAlias,
    /// A type parameter's name.
    TypeParameter,
    /// A `val` (Scala field or top-level value).
    Val,
    /// A `var` (Scala field or top-level variable).
    Var,
    /// A local `val`/`var` inside a block.
    LocalVariable,
    /// A name bound by a pattern (`case x =>`).
    PatternVariable,
    /// An `implicit` parameter (Scala implicit parameter).
    ImplicitParameter,
    /// A tag in a documentation comment (`@param`).
    DocCommentTag,
}

impl SyntaxHighlightKind {
    /// Every kind, in `as u32` order: the legend for [`SyntaxHighlights::data`].
    pub const ALL: [Self; 39] = [
        Self::Keyword,
        Self::String,
        Self::StringSpecial,
        Self::Escape,
        Self::Regexp,
        Self::Atom,
        Self::Number,
        Self::Constant,
        Self::Comment,
        Self::DocComment,
        Self::Function,
        Self::FunctionCall,
        Self::Builtin,
        Self::Type,
        Self::Namespace,
        Self::Variable,
        Self::SelfVariable,
        Self::Property,
        Self::Attribute,
        Self::Macro,
        Self::Label,
        Self::Tag,
        Self::Operator,
        Self::Punctuation,
        Self::Parameter,
        Self::Command,
        Self::Class,
        Self::Trait,
        Self::Object,
        Self::Enum,
        Self::EnumEntry,
        Self::TypeAlias,
        Self::TypeParameter,
        Self::Val,
        Self::Var,
        Self::LocalVariable,
        Self::PatternVariable,
        Self::ImplicitParameter,
        Self::DocCommentTag,
    ];

    /// The kebab-case name plugins use (`doc-comment`, `function-call`, …).
    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|k| {
            let camel = serde_json::to_value(k).ok();
            let camel = camel.as_ref().and_then(|v| v.as_str()).unwrap_or_default();
            let mut kebab = String::with_capacity(camel.len() + 2);
            for c in camel.chars() {
                if c.is_ascii_uppercase() {
                    kebab.push('-');
                    kebab.push(c.to_ascii_lowercase());
                } else {
                    kebab.push(c);
                }
            }
            kebab == name
        })
    }
}

/// Highlighted ranges of a whole document, packed like LSP semantic tokens.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SyntaxHighlights {
    /// Legend: `data` kind `i` is `kinds[i]`.
    pub kinds: Vec<SyntaxHighlightKind>,
    /// `[from, to, kind]` triples: sorted, non-overlapping UTF-16 offsets.
    pub data: Vec<u32>,
}

impl SyntaxHighlights {
    pub(crate) fn new(data: Vec<u32>) -> Self {
        Self { kinds: SyntaxHighlightKind::ALL.to_vec(), data }
    }
}

/// What a capture paints over its node.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Paint {
    Kind(SyntaxHighlightKind),
    /// `@embedded`: code inside a string, uncoloured unless captured itself.
    Clear,
}

/// Capture name prefixes, most specific first within each family.
const CAPTURES: &[(&str, Paint)] = {
    use Paint::{Clear, Kind};
    use SyntaxHighlightKind as K;
    &[
        ("embedded", Clear),
        ("keyword", Kind(K::Keyword)),
        ("include", Kind(K::Keyword)),
        ("import", Kind(K::Keyword)),
        ("conditional", Kind(K::Keyword)),
        ("repeat", Kind(K::Keyword)),
        ("exception", Kind(K::Keyword)),
        ("boolean", Kind(K::Keyword)),
        ("string.escape", Kind(K::Escape)),
        ("escape", Kind(K::Escape)),
        ("string.regex", Kind(K::Regexp)),
        ("string.regexp", Kind(K::Regexp)),
        ("string.special.symbol", Kind(K::Atom)),
        ("symbol", Kind(K::Atom)),
        ("string.special", Kind(K::StringSpecial)),
        ("string", Kind(K::String)),
        ("character", Kind(K::String)),
        ("number", Kind(K::Number)),
        ("float", Kind(K::Number)),
        ("constant.builtin", Kind(K::Constant)),
        ("constant.macro", Kind(K::Macro)),
        ("constant", Kind(K::Constant)),
        // nvim greys out unused bindings (`_acc`); IDEA shows them as variables.
        ("comment.unused", Kind(K::Variable)),
        ("comment.doc", Kind(K::DocComment)),
        ("comment.documentation", Kind(K::DocComment)),
        ("comment", Kind(K::Comment)),
        ("function.builtin", Kind(K::Builtin)),
        ("function.macro", Kind(K::Macro)),
        ("function.definition", Kind(K::Function)),
        ("function.command", Kind(K::Command)),
        ("function", Kind(K::FunctionCall)),
        ("method", Kind(K::FunctionCall)),
        ("constructor", Kind(K::Type)),
        ("type.builtin", Kind(K::Builtin)),
        ("type", Kind(K::Type)),
        ("module", Kind(K::Namespace)),
        ("namespace", Kind(K::Namespace)),
        ("variable.builtin", Kind(K::SelfVariable)),
        ("variable.member", Kind(K::Property)),
        ("variable.field", Kind(K::Property)),
        ("variable", Kind(K::Variable)),
        ("parameter.kotlin", Kind(K::Parameter)),
        ("parameter", Kind(K::Variable)),
        ("property", Kind(K::Property)),
        ("field", Kind(K::Property)),
        ("attribute", Kind(K::Attribute)),
        ("label", Kind(K::Label)),
        ("tag", Kind(K::Tag)),
        ("operator", Kind(K::Operator)),
        ("punctuation", Kind(K::Punctuation)),
        ("type.class", Kind(K::Class)),
        ("type.trait", Kind(K::Trait)),
        ("type.object", Kind(K::Object)),
        ("type.enum.entry", Kind(K::EnumEntry)),
        ("type.enum", Kind(K::Enum)),
        ("type.alias", Kind(K::TypeAlias)),
        ("type.parameter", Kind(K::TypeParameter)),
        ("variable.val", Kind(K::Val)),
        ("variable.var", Kind(K::Var)),
        ("variable.local", Kind(K::LocalVariable)),
        ("variable.pattern", Kind(K::PatternVariable)),
        ("parameter.implicit", Kind(K::ImplicitParameter)),
        ("comment.documentation.tag", Kind(K::DocCommentTag)),
    ]
};

/// Capture names that only apply to one language, consulted before [`CAPTURES`].
const SCALA_CAPTURES: &[(&str, Paint)] = {
    use Paint::{Clear, Kind};
    use SyntaxHighlightKind as K;
    &[
        // `@none` clears the string paint around interpolated identifiers (see `scala::adjust`).
        ("none", Clear),
        ("parameter", Kind(K::Parameter)),
        ("parameter.implicit", Kind(K::ImplicitParameter)),
        ("method", Kind(K::Function)),
        ("method.call", Kind(K::FunctionCall)),
    ]
};

fn language_captures(lang: &str) -> &'static [(&'static str, Paint)] {
    match lang {
        "scala" => SCALA_CAPTURES,
        _ => &[],
    }
}

/// The paint for a capture name: its longest prefix (on `.` boundaries) in
/// [`CAPTURES`]. Private captures (`@__name__`) and unknown names paint nothing.
fn paint_for(name: &str, lang: &str) -> Option<Paint> {
    if name.starts_with('_') {
        return None;
    }
    let own = language_captures(lang);
    let mut prefix = name;
    loop {
        if let Some((_, p)) = own.iter().chain(CAPTURES).find(|(n, _)| *n == prefix) {
            return Some(*p);
        }
        prefix = &prefix[..prefix.rfind('.')?];
    }
}

/// A predicate tree-sitter leaves to the caller.
enum Check {
    /// `#lua-match?` / `#not-lua-match?` on a capture's text.
    Matches {
        capture: u32,
        regex: regex_lite::Regex,
        negate: bool,
    },
    Unsupported,
}

/// Language-specific pass run on the paint buffer after the query fills it.
type Adjust = fn(&Tree, &str, &mut [u8]);

fn adjust_for(lang: &str) -> Option<Adjust> {
    match lang {
        "scala" => Some(super::scala::adjust),
        _ => None,
    }
}

pub(crate) struct HighlightQuery {
    query: Query,
    /// By capture index.
    paints: Vec<Option<Paint>>,
    /// By pattern index.
    checks: Vec<Vec<Check>>,
    first_wins: bool,
    adjust: Option<Adjust>,
}

impl HighlightQuery {
    pub(crate) fn new(
        language: &Language,
        lang: &str,
        source: &str,
        first_wins: bool,
    ) -> Result<Self, tree_sitter::QueryError> {
        let query = Query::new(language, source)?;
        let paints = query.capture_names().iter().map(|n| paint_for(n, lang)).collect();
        let checks = (0..query.pattern_count())
            .map(|i| {
                query
                    .general_predicates(i)
                    .iter()
                    .filter_map(|p| match (&*p.operator, &*p.args) {
                        // Locals are not tracked: builtins are assumed not to be shadowed.
                        ("is-not?", [QueryPredicateArg::String(s)]) if &**s == "local" => None,
                        (
                            op @ ("lua-match?" | "not-lua-match?"),
                            [QueryPredicateArg::Capture(c), QueryPredicateArg::String(pat)],
                        ) => Some(match regex_lite::Regex::new(&lua_pattern_to_regex(pat)) {
                            Ok(regex) => Check::Matches { capture: *c, regex, negate: op.starts_with("not-") },
                            Err(_) => Check::Unsupported,
                        }),
                        _ => Some(Check::Unsupported),
                    })
                    .collect()
            })
            .collect();
        Ok(Self { query, paints, checks, first_wins, adjust: adjust_for(lang) })
    }

    fn accepts(&self, m: &QueryMatch<'_, '_>, text: &str) -> bool {
        self.checks[m.pattern_index].iter().all(|check| match check {
            Check::Matches { capture, regex, negate } => m
                .captures
                .iter()
                .filter(|c| c.index == *capture)
                .all(|c| regex.is_match(&text[c.node.byte_range()]) != *negate),
            Check::Unsupported => false,
        })
    }
}

/// Translates the Lua patterns used by nvim queries (`^[A-Z][A-Z_0-9]+$`, `^//!`) to regex syntax.
fn lua_pattern_to_regex(pat: &str) -> String {
    let class = |c: char| match c {
        'a' => Some("A-Za-z"),
        'd' => Some("0-9"),
        'l' => Some("a-z"),
        'u' => Some("A-Z"),
        'w' => Some("A-Za-z0-9"),
        's' => Some("\\s"),
        'x' => Some("0-9A-Fa-f"),
        'p' => Some("[:punct:]"),
        _ => None,
    };
    let mut out = String::with_capacity(pat.len() + 8);
    let mut in_set = false;
    let mut chars = pat.chars();
    while let Some(c) = chars.next() {
        match c {
            '%' => {
                let Some(next) = chars.next() else { break };
                match class(next) {
                    Some(set) if in_set => out.push_str(set),
                    Some(set) => {
                        out.push('[');
                        out.push_str(set);
                        out.push(']');
                    }
                    None => out.push_str(&regex_lite::escape(&next.to_string())),
                }
            }
            '[' if !in_set => {
                in_set = true;
                out.push(c);
            }
            ']' if in_set => {
                in_set = false;
                out.push(c);
            }
            // Lua's lazy `*` (inside a set, `-` is a range).
            '-' if !in_set => out.push_str("*?"),
            '\\' | '{' | '}' | '|' => {
                out.push('\\');
                out.push(c);
            }
            _ => out.push(c),
        }
    }
    out
}

/// Byte value for "no colour" in the paint buffer; kinds are `1 + index`.
pub(super) const NONE: u8 = 0;

/// The paint buffer byte for a kind.
pub(super) fn kind_value(kind: SyntaxHighlightKind) -> u8 {
    1 + kind as u8
}

/// A grammar's `injections.scm`: which ranges hold another language, and which.
pub(crate) struct InjectionQuery {
    query: Query,
    content: u32,
    language: Option<u32>,
}

/// A range of the document written in another language.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Injection {
    /// Lowercased language name: a bundled grammar's name.
    pub language: String,
    pub range: std::ops::Range<usize>,
}

impl InjectionQuery {
    pub(crate) fn new(language: &Language, source: &str) -> Result<Self, tree_sitter::QueryError> {
        let query = Query::new(language, source)?;
        let capture = |name: &str| query.capture_names().iter().position(|n| *n == name).map(|i| i as u32);
        let content = capture("injection.content").ok_or_else(|| tree_sitter::QueryError {
            row: 0,
            column: 0,
            offset: 0,
            message: "injections query has no @injection.content capture".to_owned(),
            kind: tree_sitter::QueryErrorKind::Capture,
        })?;
        let language = capture("injection.language");
        Ok(Self { query, content, language })
    }

    /// The static `(#set! injection.language "…")` of a pattern.
    fn static_language(&self, pattern: usize) -> Option<&str> {
        self.query
            .property_settings(pattern)
            .iter()
            .find(|p| &*p.key == "injection.language")
            .and_then(|p| p.value.as_deref())
    }

    pub(crate) fn injections(&self, tree: &Tree, text: &str) -> Vec<Injection> {
        let mut found: Vec<Injection> = Vec::new();
        let mut cursor = QueryCursor::new();
        let mut matches = cursor.matches(&self.query, tree.root_node(), text.as_bytes());
        while let Some(m) = matches.next() {
            let named = self.language.and_then(|index| {
                m.captures.iter().find(|c| c.index == index).map(|c| text[c.node.byte_range()].trim().to_owned())
            });
            let Some(language) = named.or_else(|| self.static_language(m.pattern_index).map(str::to_owned)) else {
                continue;
            };
            for capture in m.captures.iter().filter(|c| c.index == self.content) {
                let range = capture.node.byte_range();
                let injection = Injection { language: language.to_ascii_lowercase(), range };
                if injection.range.start < injection.range.end && !found.contains(&injection) {
                    found.push(injection);
                }
            }
        }
        found
    }
}

/// One capture to paint: wider nodes first, so inner nodes overwrite; a later layer (injected
/// code) overwrites the host on equal width, then the pattern order decides.
struct Painted {
    width: usize,
    layer: usize,
    rank: usize,
    start: usize,
    end: usize,
    paint: Paint,
}

fn collect_paints(q: &HighlightQuery, tree: &Tree, text: &str, layer: usize, out: &mut Vec<Painted>) {
    let mut cursor = QueryCursor::new();
    let mut matches = cursor.matches(&q.query, tree.root_node(), text.as_bytes());
    while let Some(m) = matches.next() {
        if !q.accepts(m, text) {
            continue;
        }
        for c in m.captures {
            if let Some(paint) = q.paints[c.index as usize] {
                let r = c.node.byte_range();
                if r.start < r.end {
                    let rank = if q.first_wins { usize::MAX - m.pattern_index } else { m.pattern_index };
                    out.push(Painted { width: r.end - r.start, layer, rank, start: r.start, end: r.end, paint });
                }
            }
        }
    }
}

/// A parse of the injected ranges of one language, highlighted by that language's query.
pub(crate) struct Layer<'a> {
    pub query: &'a HighlightQuery,
    pub tree: Tree,
}

/// `[from, to, kind]` UTF-16 triples for `text`; see [`SyntaxHighlights::data`]. `layers` are the
/// injected languages' trees over the same text; their captures compete with the host's by node
/// size alone.
pub(crate) fn highlights(q: &HighlightQuery, tree: &Tree, text: &str, layers: &[Layer]) -> Vec<u32> {
    let mut captures: Vec<Painted> = Vec::new();
    collect_paints(q, tree, text, 0, &mut captures);
    for (i, layer) in layers.iter().enumerate() {
        collect_paints(layer.query, &layer.tree, text, i + 1, &mut captures);
    }
    captures.sort_by(|a, b| b.width.cmp(&a.width).then(a.layer.cmp(&b.layer)).then(a.rank.cmp(&b.rank)));

    let mut painted = vec![NONE; text.len()];
    for &Painted { start, end, paint, .. } in &captures {
        let v = match paint {
            Paint::Kind(k) => kind_value(k),
            Paint::Clear => NONE,
        };
        painted[start..end].fill(v);
    }
    if let Some(adjust) = q.adjust {
        adjust(tree, text, &mut painted);
    }

    let lines = LineIndex::new(text);
    let mut data = Vec::new();
    let mut i = 0;
    while i < painted.len() {
        let v = painted[i];
        let start = i;
        while i < painted.len() && painted[i] == v {
            i += 1;
        }
        // Node boundaries are char boundaries; whitespace-only runs stay uncoloured.
        if v != NONE && text.is_char_boundary(start) && text.is_char_boundary(i) && !text[start..i].trim().is_empty() {
            data.extend([lines.utf16_at(start) as u32, lines.utf16_at(i) as u32, (v - 1) as u32]);
        }
    }
    data
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_names_fold_to_the_longest_known_prefix() {
        use SyntaxHighlightKind as K;
        assert_eq!(paint_for("keyword.function", ""), Some(Paint::Kind(K::Keyword)));
        assert_eq!(paint_for("string.special.symbol", ""), Some(Paint::Kind(K::Atom)));
        assert_eq!(paint_for("string.special.path", ""), Some(Paint::Kind(K::StringSpecial)));
        assert_eq!(paint_for("comment.doc.__attribute__", ""), Some(Paint::Kind(K::DocComment)));
        assert_eq!(paint_for("punctuation.bracket", ""), Some(Paint::Kind(K::Punctuation)));
        assert_eq!(paint_for("parameter.kotlin", ""), Some(Paint::Kind(K::Parameter)));
        assert_eq!(paint_for("parameter", ""), Some(Paint::Kind(K::Variable)));
        assert_eq!(paint_for("parameter", "scala"), Some(Paint::Kind(K::Parameter)));
        assert_eq!(paint_for("parameter.implicit", "scala"), Some(Paint::Kind(K::ImplicitParameter)));
        assert_eq!(paint_for("variable.parameter", ""), Some(Paint::Kind(K::Variable)));
        assert_eq!(paint_for("embedded", ""), Some(Paint::Clear));
        assert_eq!(paint_for("__name__", ""), None);
        assert_eq!(paint_for("spell", ""), None);
        assert_eq!(paint_for("type.class", ""), Some(Paint::Kind(K::Class)));
        assert_eq!(paint_for("type.enum.entry", ""), Some(Paint::Kind(K::EnumEntry)));
        assert_eq!(paint_for("type.enum", ""), Some(Paint::Kind(K::Enum)));
        assert_eq!(paint_for("variable.pattern", ""), Some(Paint::Kind(K::PatternVariable)));
        assert_eq!(paint_for("comment.documentation.tag", ""), Some(Paint::Kind(K::DocCommentTag)));
    }

    /// `(text, kind)` of every highlighted range.
    fn spans(lang: &str, text: &str) -> Vec<(String, SyntaxHighlightKind)> {
        let h = crate::Syntax::new().highlights(&ide_core::LanguageId::new(lang), text).unwrap();
        let units: Vec<u16> = text.encode_utf16().collect();
        h.data
            .chunks(3)
            .map(|t| (String::from_utf16(&units[t[0] as usize..t[1] as usize]).unwrap(), h.kinds[t[2] as usize]))
            .collect()
    }

    #[test]
    fn kotlin_supplements_stream_highlighting_with_declaration_roles() {
        use SyntaxHighlightKind as K;
        let src = "package palette\n/** Docs */\n@Deprecated(\"old\")\nclass Greeter(val name: String) {\n var count: Int = 0\n fun greet(prefix: String): String { val message = \"hello\\n\"; println(message); return prefix }\n}\ntypealias Handler = (String) -> Unit\nvalue class UserId(val value: String)\n";
        let got = spans("kotlin", src);
        for (text, expected) in [
            ("Deprecated", K::Attribute),
            ("Greeter", K::Type),
            ("name", K::Property),
            ("count", K::Property),
            ("greet", K::Function),
            ("prefix", K::Parameter),
            ("message", K::Variable),
            ("println", K::FunctionCall),
            ("Handler", K::Type),
            ("value", K::Keyword),
            ("/** Docs */", K::DocComment),
            ("\\n", K::Escape),
        ] {
            assert!(
                got.iter().any(|(word, kind)| word == text && *kind == expected),
                "missing {text}: {expected:?} in {got:?}"
            );
        }
    }

    #[test]
    fn fish_highlights_keywords_only_as_commands() {
        use SyntaxHighlightKind as K;
        let src =
            "function greet -a who\n  for f in *.txt\n    git add $f\n  end\n  echo if \"hi $who\" 42 # done\nend\n";
        let got = spans("fish", src);
        for (text, expected) in [
            ("function", K::Keyword),
            ("greet", K::Function),
            ("for", K::Keyword),
            ("git", K::Command),
            ("$f", K::Variable),
            ("$who", K::Variable),
            ("echo", K::Builtin),
            ("42", K::Number),
            ("# done", K::Comment),
        ] {
            assert!(
                got.iter().any(|(word, kind)| word == text && *kind == expected),
                "missing {text}: {expected:?} in {got:?}"
            );
        }
        assert!(!got.iter().any(|(word, _)| word == "if"), "{got:?}");
    }

    #[test]
    fn shell_scripts_highlight_declarations_commands_and_function_names() {
        use SyntaxHighlightKind as K;
        let src = "this::check_process() {\n  local process\n  process=\"${1:?}\"\n  if [ -x \"$(command -v pgrep)\" ]; then\n    if pgrep -f -q \"${process}\"; then\n      functions::exit 1 \"'${process}' is running\"\n    fi\n  fi\n}\n# done\n";
        let got = spans("shellscript", src);
        for (text, expected) in [
            ("this::check_process", K::Function),
            ("local", K::Keyword),
            ("if", K::Keyword),
            ("command", K::Command),
            ("pgrep", K::Command),
            ("functions::exit", K::Command),
            ("process", K::Variable),
            ("# done", K::Comment),
        ] {
            assert!(
                got.iter().any(|(word, kind)| word == text && *kind == expected),
                "missing {text}: {expected:?} in {got:?}"
            );
        }
        // An expansion inside a string is not string-coloured.
        assert!(!got.iter().any(|(word, kind)| word.contains("${process}") && *kind == K::String), "{got:?}");
    }

    fn has(got: &[(String, SyntaxHighlightKind)], text: &str, kind: SyntaxHighlightKind) -> bool {
        got.iter().any(|(word, k)| word == text && *k == kind)
    }

    #[test]
    fn cfml_highlights_a_cfscript_block_through_the_injected_grammar() {
        use SyntaxHighlightKind as K;
        let src = "<cfset total = 1>\n<cfscript>\n  function add(a, b) {\n    return a + b;\n  }\n</cfscript>\n";
        let got = spans("cfml", src);
        assert!(has(&got, "function", K::Keyword), "{got:?}");
        assert!(has(&got, "return", K::Keyword), "{got:?}");
    }

    #[test]
    fn cfml_highlights_a_script_style_component() {
        use SyntaxHighlightKind as K;
        let src = "component displayname=\"Users\" {\n  public string function name() {\n    return \"x\";\n  }\n}\n";
        let got = spans("cfml", src);
        assert!(has(&got, "function", K::Keyword), "{got:?}");
        assert!(
            has(&got, "\"x\"", K::String) || got.iter().any(|(w, k)| w.contains('x') && *k == K::String),
            "{got:?}"
        );
    }

    #[test]
    fn cfml_highlights_the_sql_of_a_cfquery() {
        use SyntaxHighlightKind as K;
        let src = "<cfquery name=\"q\">\n  SELECT id FROM users WHERE id = 1\n</cfquery>\n";
        let got = spans("cfml", src);
        assert!(got.iter().any(|(w, k)| w.eq_ignore_ascii_case("select") && *k == K::Keyword), "{got:?}");
    }

    #[test]
    fn a_host_that_has_not_opted_in_to_injections_is_highlighted_by_its_own_grammar_only() {
        use SyntaxHighlightKind as K;
        let src = "<cfscript>\n  function add(a, b) {\n    return a + b;\n  }\n</cfscript>\n<cfquery name=\"q\">SELECT id FROM users</cfquery>\n";
        let mut configs = crate::LanguageRegistry::load(None).unwrap().all();
        configs.iter_mut().for_each(|c| c.injections = false);
        let plain = crate::Syntax::with_languages(&configs);
        let h = plain.highlights(&ide_core::LanguageId::new("cfml"), src).unwrap();
        let units: Vec<u16> = src.encode_utf16().collect();
        let got: Vec<(String, K)> = h
            .data
            .chunks(3)
            .map(|t| (String::from_utf16(&units[t[0] as usize..t[1] as usize]).unwrap(), h.kinds[t[2] as usize]))
            .collect();
        assert!(!has(&got, "return", K::Keyword), "{got:?}");
        assert!(!got.iter().any(|(w, k)| w.eq_ignore_ascii_case("select") && *k == K::Keyword), "{got:?}");
        assert!(!spans("cfml", src).is_empty());
    }

    #[test]
    fn cfml_highlights_script_and_style_elements_with_the_embedded_grammars() {
        use SyntaxHighlightKind as K;
        let src = "<script>\n  const total = 1;\n</script>\n<style>\n  .box { color: red; }\n</style>\n";
        let got = spans("cfml", src);
        assert!(has(&got, "const", K::Keyword), "{got:?}");
        assert!(got.iter().any(|(w, _)| w == "color" || w == "red" || w == ".box"), "{got:?}");
    }

    #[test]
    fn cfml_injections_keep_utf16_offsets_after_multibyte_text() {
        use SyntaxHighlightKind as K;
        let src = "<p>héllo 😀</p>\n<cfscript>\n  return \"ü\";\n</cfscript>\n";
        let got = spans("cfml", src);
        assert!(has(&got, "return", K::Keyword), "{got:?}");
    }

    #[test]
    fn cfml_highlighting_survives_unclosed_mismatched_and_empty_injections() {
        for src in [
            "<cfscript>\nfunction broken( {\n",
            "<cfquery name=\"q\">SELECT",
            "<cfscript></cfscript><cfquery></cfquery><script></script><style></style>",
            "component {\nfunction f() {\n",
            "<cffunction name=\"a\"></cfif></cffunction><cfscript>",
            "",
        ] {
            let _ = crate::Syntax::new().highlights(&ide_core::LanguageId::new("cfml"), src);
        }
    }

    #[test]
    fn embedded_highlights_do_not_change_the_files_of_the_embedded_language() {
        let syntax = crate::Syntax::new();
        assert!(syntax.highlights(&ide_core::LanguageId::new("javascript"), "const total = 1;\n").is_none());
        assert!(syntax.highlights(&ide_core::LanguageId::new("css"), ".box { color: red; }\n").is_none());
    }

    #[test]
    fn cfscript_files_are_highlighted_by_the_cfscript_grammar() {
        use SyntaxHighlightKind as K;
        let got = spans("cfscript", "// note\nfunction add(a, b) {\n  return a + b;\n}\n");
        assert!(has(&got, "function", K::Keyword), "{got:?}");
        assert!(has(&got, "// note", K::Comment), "{got:?}");
    }

    #[test]
    fn non_kotlin_parameters_keep_variable_highlighting() {
        for (lang, src) in [
            ("graphql", "query Hero { hero(id: 1) { name } }"),
            ("gdscript", "func greet(id: int):\n\tpass\n"),
            ("zig", "fn greet(id: u32) void {}"),
            ("nix", "{ id }: id"),
        ] {
            let got = spans(lang, src);
            assert!(
                got.iter().any(|(text, kind)| text == "id" && *kind == SyntaxHighlightKind::Variable),
                "{lang}: {got:?}"
            );
            assert!(!got.iter().any(|(_, kind)| *kind == SyntaxHighlightKind::Parameter), "{lang}: {got:?}");
        }
    }

    #[test]
    fn kotlin_constructor_defaults_are_not_declarations() {
        let got = spans("kotlin", "class Example(val name: String = fallback, count: Int = defaultCount)");
        assert!(got.iter().any(|(text, kind)| text == "name" && *kind == SyntaxHighlightKind::Property));
        assert!(got.iter().any(|(text, kind)| text == "count" && *kind == SyntaxHighlightKind::Parameter));
        for reference in ["fallback", "defaultCount"] {
            assert!(!got.iter().any(|(text, _)| text == reference), "{got:?}");
        }
    }

    #[test]
    fn highlights_elixir() {
        use SyntaxHighlightKind as K;
        let src = "defmodule Greeter do\n  @moduledoc \"Hi\"\n  # 😀 note\n  def hello(name, _opts) do\n    IO.puts(\"Hello #{name}\")\n    :ok\n  end\nend\n";
        let got = spans("elixir", src);
        let kind = |t: &str| got.iter().find(|(s, _)| s == t).map(|(_, k)| *k);
        assert_eq!(kind("defmodule"), Some(K::Keyword));
        assert_eq!(kind("Greeter"), Some(K::Namespace));
        assert_eq!(kind("\"Hi\""), Some(K::DocComment));
        assert_eq!(kind("# 😀 note"), Some(K::Comment));
        assert_eq!(kind("def"), Some(K::Keyword));
        assert_eq!(kind("hello"), Some(K::FunctionCall));
        assert_eq!(kind("_opts"), Some(K::Variable));
        assert_eq!(kind("puts"), Some(K::FunctionCall));
        // Interpolation clears the string colour; its contents are coloured on their own.
        assert_eq!(kind("\"Hello "), Some(K::String));
        assert_eq!(kind("#{"), Some(K::Punctuation));
        assert_eq!(kind(":ok"), Some(K::Atom));
        assert_eq!(kind("end"), Some(K::Keyword));
        // Sorted and non-overlapping.
        assert!(sorted_non_overlapping("elixir", src));
    }

    #[test]
    fn highlights_scala() {
        use SyntaxHighlightKind as K;
        let src = "// hi\npackage demo\n\nclass Greeter(name: String) {\n  val greeting: String = \"hello\"\n  def greet(prefix: String): String = greeting + prefix\n}\nobject Main {\n  def main(args: Array[String]): Unit = println(s\"$greeting\", 42)\n}\n";
        let got = spans("scala", src);
        let kind = |t: &str| got.iter().find(|(s, _)| s == t).map(|(_, k)| *k);
        assert_eq!(kind("// hi"), Some(K::Comment));
        assert_eq!(kind("package"), Some(K::Keyword));
        assert_eq!(kind("class"), Some(K::Keyword));
        assert_eq!(kind("Greeter"), Some(K::Class));
        assert_eq!(kind("String"), Some(K::Type));
        assert_eq!(kind("name"), Some(K::Parameter));
        assert_eq!(kind("val"), Some(K::Keyword));
        assert_eq!(kind("greeting"), Some(K::Val));
        assert_eq!(kind("\"hello\""), Some(K::String));
        assert_eq!(kind("def"), Some(K::Keyword));
        // Method declarations use the declaration colour; calls use the call colour.
        assert_eq!(kind("greet"), Some(K::Function));
        assert_eq!(kind("prefix"), Some(K::Parameter));
        assert_eq!(kind("object"), Some(K::Keyword));
        assert_eq!(kind("Main"), Some(K::Object));
        assert_eq!(kind("main"), Some(K::Function));
        assert_eq!(kind("args"), Some(K::Parameter));
        assert_eq!(kind("Array"), Some(K::Type));
        assert_eq!(kind("Unit"), Some(K::Type));
        assert_eq!(kind("println"), Some(K::FunctionCall));
        // Interpolated string: the interpolator is a call, `$` punctuation and the
        // interpolated identifier a variable (not string-coloured).
        assert_eq!(kind("s"), Some(K::FunctionCall));
        assert_eq!(kind("$"), Some(K::Punctuation));
        // The interpolated reference is a variable; the declaration above keeps its Val colour.
        assert!(got.iter().any(|(text, kind)| text == "greeting" && *kind == K::Variable), "{got:?}");
        assert_eq!(kind("42"), Some(K::Number));
        // Sorted and non-overlapping.
        assert!(sorted_non_overlapping("scala", src));
    }

    #[test]
    fn scala_syntax_roles_docs_patterns_and_interpolations() {
        use SyntaxHighlightKind as K;
        let src = "package demo.app\n/** Docs @param name the name @return the result */\nclass Box[+A](val value: A) {\n  private var cache: Map[String, A] = Map.empty\n  def get[B >: A](implicit ctx: Context, name: String): Option[B] = {\n    val local = name\n    cache.get(name) match {\n      case Some(v) => Some(v)\n      case _ => None\n    }\n  }\n  type Alias = A\n}\ntrait Named\nenum Color { case Red, Green }\nobject Main {\n  def main(args: Array[String]): Unit = {\n    val box = new Box(1)\n    println(s\"value=$local ${box.get(\"x\")} \\n\")\n  }\n}\n";
        let got = spans("scala", src);
        for (text, expected) in [
            ("/** Docs ", K::DocComment),
            ("@param", K::DocCommentTag),
            ("@return", K::DocCommentTag),
            ("Box", K::Class),
            ("A", K::TypeParameter),
            ("value", K::Parameter),
            ("var", K::Keyword),
            ("cache", K::Var),
            ("get", K::Function),
            ("B", K::TypeParameter),
            ("name", K::ImplicitParameter),
            ("ctx", K::ImplicitParameter),
            ("local", K::LocalVariable),
            ("v", K::PatternVariable),
            ("_", K::PatternVariable),
            ("Alias", K::TypeAlias),
            ("Named", K::Trait),
            ("Color", K::Enum),
            ("Red", K::EnumEntry),
            ("Green", K::EnumEntry),
            ("Main", K::Object),
            ("box", K::LocalVariable),
            ("\\n", K::Escape),
        ] {
            assert!(
                got.iter().any(|(word, kind)| word == text && *kind == expected),
                "missing {text}: {expected:?} in {got:?}"
            );
        }
        // Calls inside `${…}` keep their own colours; the interpolated variable is not a string.
        assert!(got.contains(&("get".to_owned(), K::FunctionCall)), "{got:?}");
        assert!(got.contains(&("\"x\"".to_owned(), K::String)), "{got:?}");
        assert!(got.contains(&("local".to_owned(), K::LocalVariable)), "{got:?}");
        assert!(sorted_non_overlapping("scala", src));
    }

    /// Highlights are sorted by start and never overlap.
    fn sorted_non_overlapping(lang: &str, text: &str) -> bool {
        let h = crate::Syntax::new().highlights(&ide_core::LanguageId::new(lang), text).unwrap();
        h.data.chunks(3).zip(h.data.chunks(3).skip(1)).all(|(a, b)| a[0] < a[1] && a[1] <= b[0])
    }

    #[test]
    fn highlights_other_grammar_only_languages() {
        use SyntaxHighlightKind as K;
        type Expect<'a> = &'a [(&'a str, SyntaxHighlightKind)];
        let cases: &[(&str, &str, Expect)] = &[
            (
                "zig",
                "const std = @import(\"std\");\n// hi\npub fn main() void {\n    var x: u32 = 42;\n    _ = x;\n}\n",
                &[
                    ("const", K::Keyword),
                    ("\"std\"", K::String),
                    ("// hi", K::Comment),
                    ("42", K::Number),
                    ("u32", K::Builtin),
                ],
            ),
            (
                "odin",
                "package main\nimport \"core:fmt\"\n// hi\nmain :: proc() {\n    x: u32 = 42\n    fmt.println(x)\n}\n",
                &[
                    ("package", K::Keyword),
                    ("\"core:fmt\"", K::String),
                    ("// hi", K::Comment),
                    ("proc", K::Keyword),
                    ("42", K::Number),
                    ("u32", K::Builtin),
                ],
            ),
            (
                "c3",
                "module demo;\nimport std::io;\n// hi\nfn int twice(int n) {\n    return n * 42;\n}\nString s = \"hello\";\n",
                &[
                    ("module", K::Keyword),
                    ("import", K::Keyword),
                    ("fn", K::Keyword),
                    ("return", K::Keyword),
                    ("int", K::Builtin),
                    ("// hi", K::Comment),
                    ("42", K::Number),
                    ("\"hello\"", K::String),
                ],
            ),
            (
                "gleam",
                "import gleam/io\n// hi\n@external(erlang, \"m\", \"f\")\npub fn ext() -> Int\n\npub fn main() {\n  let x: Int = 42\n  x |> io.debug\n  io.println(\"hi\")\n}\n",
                &[
                    ("import", K::Keyword),
                    ("pub", K::Keyword),
                    ("// hi", K::Comment),
                    ("42", K::Number),
                    ("|>", K::Operator),
                    ("io", K::Namespace),
                    ("println", K::FunctionCall),
                    ("@external", K::Attribute),
                    ("Int", K::Type),
                    // A declared name: with the last pattern winning it would be a Variable.
                    ("main", K::FunctionCall),
                ],
            ),
            (
                "nix",
                "{ pkgs ? import <nixpkgs> {} }:\n# hi\nlet x = 1; in pkgs.mkShell { name = \"dev\"; }\n",
                &[
                    ("let", K::Keyword),
                    ("# hi", K::Comment),
                    ("1", K::Number),
                    ("\"dev\"", K::String),
                    ("import", K::Builtin),
                ],
            ),
            (
                "graphql",
                "# hi\nquery Hero($id: ID!) @cached {\n  hero(id: $id) { name ...Friends }\n}\nenum Episode { NEWHOPE }\n",
                &[
                    ("# hi", K::Comment),
                    ("query", K::Keyword),
                    ("Hero", K::FunctionCall),
                    ("$id", K::Variable),
                    ("ID", K::Type),
                    ("@cached", K::Attribute),
                    ("name", K::Property),
                    ("Friends", K::FunctionCall),
                    ("NEWHOPE", K::Constant),
                ],
            ),
            (
                "prisma",
                "// hi\n/// Doc\nmodel User {\n  id    Int     @id @default(autoincrement())\n  email String? @db.VarChar(255)\n  role  Role\n  @@index([email])\n}\nenum Role { ADMIN }\ndatasource db {\n  provider = \"postgresql\"\n}\n",
                &[
                    ("// hi", K::Comment),
                    ("/// Doc", K::DocComment),
                    ("model", K::Keyword),
                    ("User", K::Type),
                    ("id", K::Property),
                    ("Int", K::Type),
                    ("@id", K::Attribute),
                    ("@default", K::Attribute),
                    ("autoincrement", K::FunctionCall),
                    ("VarChar", K::Attribute),
                    ("255", K::Number),
                    ("Role", K::Type),
                    ("@@index", K::Attribute),
                    ("ADMIN", K::Constant),
                    ("provider", K::Property),
                    ("\"postgresql\"", K::String),
                ],
            ),
            (
                "hcl",
                "# hi\nresource \"aws_instance\" \"web\" {\n  ami   = var.ami\n  count = 2\n  tags  = { Name = \"web-${var.env}\" }\n  name  = upper(\"x\")\n}\n",
                &[
                    ("# hi", K::Comment),
                    ("resource", K::Keyword),
                    ("aws_instance", K::Type),
                    ("ami", K::Property),
                    ("2", K::Number),
                    ("upper", K::FunctionCall),
                    ("\"web-", K::String),
                    ("env", K::Property),
                    ("var", K::Variable),
                ],
            ),
            ("make", "# hi\nCC := gcc\nall: main.o\n\t$(CC) -o app main.o\n", &[("# hi", K::Comment)]),
            (
                "gdscript",
                "extends Node2D\nclass_name Player\n# hi\n@export var speed: float = 1.5\nconst MAX_HP = 10\nsignal died(cause)\n\nfunc _ready() -> void:\n\tvar label = $Label\n\tself.position.x += speed\n\tprint(\"ready\", &\"name\", 3)\n",
                &[
                    ("extends", K::Keyword),
                    ("Node2D", K::Type),
                    ("class_name", K::Keyword),
                    ("Player", K::Type),
                    ("# hi", K::Comment),
                    ("@export", K::Attribute),
                    ("var", K::Keyword),
                    ("float", K::Type),
                    ("1.5", K::Number),
                    ("MAX_HP", K::Constant),
                    ("signal", K::Keyword),
                    ("func", K::Keyword),
                    ("_ready", K::Function),
                    ("$Label", K::StringSpecial),
                    ("self", K::SelfVariable),
                    ("print", K::FunctionCall),
                    ("\"ready\"", K::String),
                    ("&\"name\"", K::StringSpecial),
                    ("3", K::Number),
                ],
            ),
        ];
        for (lang, src, expect) in cases {
            let got = spans(lang, src);
            for (text, kind) in *expect {
                assert!(got.iter().any(|(s, k)| s == text && k == kind), "{lang}: {text:?} as {kind:?} in {got:?}");
            }
        }
    }

    #[test]
    fn unity_yaml_highlights_signed_anchors_after_non_ascii_text() {
        let src = "  m_Name: 𐐀\r\n--- !u!114 &-987654321 stripped\r\n  ref: {fileID: -34}\n";
        let got = spans("unity-yaml", src);
        for number in ["-987654321", "-34"] {
            assert!(got.contains(&(number.to_owned(), SyntaxHighlightKind::Number)), "{got:?}");
        }
        assert!(got.contains(&("stripped".to_owned(), SyntaxHighlightKind::Keyword)));
    }

    #[test]
    fn highlights_unity_yaml_headers_markers_ids_and_guids() {
        use SyntaxHighlightKind as K;
        let src = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!1 &123456789 stripped\nGameObject:\n  m_Name: Player\n  m_Component:\n  - component: {fileID: 987654321}\n--- !u!114 &555\nMonoBehaviour:\n  m_Script: {fileID: 11500000, guid: 0123456789abcdef0123456789abcdef, type: 3}\n  m_Other: {guid: 0123456789ABCDEF0123456789abcdef}\n";
        let got = spans("unity-yaml", src);
        for (text, expected) in [
            ("%YAML", K::Keyword),
            ("1.1", K::Number),
            ("%TAG", K::Keyword),
            ("!u!", K::Tag),
            ("tag:unity3d.com,2011:", K::StringSpecial),
            ("--- !u!", K::Keyword),
            ("1", K::Number),
            ("123456789", K::Number),
            ("stripped", K::Keyword),
            ("fileID", K::Property),
            ("987654321", K::Number),
            ("11500000", K::Number),
            ("guid", K::Property),
            ("0123456789abcdef0123456789abcdef", K::Constant),
            ("0123456789ABCDEF0123456789abcdef", K::Constant),
        ] {
            assert!(
                got.iter().any(|(word, kind)| word == text && *kind == expected),
                "missing {text}: {expected:?} in {got:?}"
            );
        }
        assert!(!got.iter().any(|(word, _)| word == "m_Name" || word == "Player"), "{got:?}");
        assert!(sorted_non_overlapping("unity-yaml", src));
    }

    #[test]
    fn languages_without_a_query_have_none() {
        assert_eq!(crate::Syntax::new().highlights(&ide_core::LanguageId::new("rust"), "fn a() {}"), None);
        assert_eq!(crate::Syntax::new().highlights(&ide_core::LanguageId::new("plaintext"), "hello"), None);
    }

    #[test]
    fn every_highlights_query_compiles() {
        for spec in super::super::grammars::SPECS {
            if let Some(h) = &spec.highlights {
                let lang = Language::new(spec.language);
                if let Err(e) = HighlightQuery::new(&lang, spec.name, h.query, h.first_wins) {
                    panic!("{}: {e}", spec.name);
                }
            }
        }
    }

    #[test]
    fn lua_patterns_translate() {
        assert_eq!(lua_pattern_to_regex("^[A-Z][A-Z_0-9]+$"), "^[A-Z][A-Z_0-9]+$");
        assert_eq!(lua_pattern_to_regex("^//!"), "^//!");
        assert_eq!(lua_pattern_to_regex("^%u[%w_]*$"), "^[A-Z][A-Za-z0-9_]*$");
        assert_eq!(lua_pattern_to_regex("a.-b%."), "a.*?b\\.");
    }

    #[test]
    fn legend_matches_discriminants() {
        for (i, k) in SyntaxHighlightKind::ALL.iter().enumerate() {
            assert_eq!(*k as usize, i);
        }
    }
}

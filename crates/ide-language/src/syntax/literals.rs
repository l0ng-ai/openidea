//! Comments and string literals of a text, for Find in Files' search context
//! filter ("In comments", "Except string literals", …).

use super::{TreeError, folding::is_comment};
use regex_lite::Regex;
use std::{collections::HashSet, sync::LazyLock};
use tree_sitter::{Node, Tree, TreeCursor};

/// What a [`Literal`] range is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LiteralKind {
    Comment,
    String,
}

/// A comment or string literal: byte range of the outermost node.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Literal {
    pub start: usize,
    pub end: usize,
    pub kind: LiteralKind,
}

/// Nodes with string content whose own kind doesn't say "string": PHP heredocs and shell commands,
/// Ruby symbols, regular expressions and `%x`, TypeScript template literal types, CFML `catch` types.
const HOLDS_STRING_CONTENT: &[&str] = &[
    "heredoc_body",
    "shell_command_expression",
    "bare_symbol",
    "delimited_symbol",
    "regex",
    "subshell",
    "template_literal_type",
    "catch_type",
];

fn kind_of(node: &Node<'_>) -> Option<LiteralKind> {
    if !node.is_named() {
        return None;
    }
    let kind = node.kind();
    // The text of a literal is inside its node, which the walk doesn't enter. Met on its own it is
    // left over from error recovery and can run to the end of the file (Kotlin 2.2's `$$"…"`, a
    // string that is still being typed), unless the literal's node isn't called a string.
    if matches!(kind, "string_content" | "string_fragment" | "template_fragment")
        && !node.parent().is_some_and(|parent| HOLDS_STRING_CONTENT.contains(&parent.kind()))
    {
        return None;
    }
    if is_comment(kind) {
        Some(LiteralKind::Comment)
    } else if kind.contains("string") || matches!(kind, "char_literal" | "character_literal" | "rune_literal") {
        Some(LiteralKind::String)
    } else {
        None
    }
}

/// Comments and string literals in document order; nested ones (a string in a
/// comment, interpolations) are covered by the outermost.
pub(crate) fn literals(tree: &Tree) -> Vec<Literal> {
    let mut out = Vec::new();
    let mut cursor = tree.walk();
    loop {
        let node = cursor.node();
        let kind = kind_of(&node);
        if let Some(kind) = kind {
            out.push(Literal { start: node.start_byte(), end: node.end_byte(), kind });
        }
        if kind.is_none() && cursor.goto_first_child() {
            continue;
        }
        loop {
            if cursor.goto_next_sibling() {
                break;
            }
            if !cursor.goto_parent() {
                return out;
            }
        }
    }
}

/// What a [`SpellingRegion`] covers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpellingKind {
    Comment,
    String,
    /// The name a declaration introduces (not its uses).
    Name,
}

/// Text the Typo inspection checks: byte range in document order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpellingRegion {
    pub start: usize,
    pub end: usize,
    pub kind: SpellingKind,
    /// A raw / verbatim string: backslashes are literal text, not escapes
    /// (`r"\user"`, `r#"…"#`, `` `…` ``, `@"…"`). The spelling layer must not
    /// skip the character after a `\` in one of these.
    pub raw: bool,
}

/// Whether `node` is a string literal whose backslashes are not escapes.
fn is_raw_string(node: &Node<'_>, text: &str) -> bool {
    let kind = node.kind();
    // Rust/C++/C# grammars name the node directly.
    if kind == "raw_string_literal" || kind == "verbatim_string_literal" || kind.contains("raw_string") {
        return true;
    }
    // Go backtick strings and Python `r`/`fr`/`rb` prefixes: the grammar uses
    // the generic `string` node, so inspect the literal's own prefix.
    if kind == "string" || kind == "string_literal" {
        let literal = &text[node.start_byte()..node.end_byte()];
        if literal.starts_with('`') {
            return true;
        }
        let quote = literal.find(['"', '\'']);
        let prefix = quote.map_or("", |i| &literal[..i]);
        return !prefix.is_empty()
            && prefix.chars().any(|c| c == 'r' || c == 'R')
            && prefix.chars().all(|c| matches!(c, 'r' | 'R' | 'b' | 'B' | 'f' | 'F' | 'u' | 'U'));
    }
    false
}

fn is_name_leaf(kind: &str) -> bool {
    kind.contains("identifier") || kind == "name"
}

/// Node kinds whose `name` field is a use, not a declaration.
const USE_PARENTS: &[&str] =
    &["invocation", "call", "access", "scoped", "reference", "expression", "selector", "qualified", "use_", "import"];

/// Whether the identifier leaf under `cursor` is the name a declaration
/// introduces (`fn name`, `let pattern`, `int *declarator`, parameters,
/// `name = …` assignments) rather than a use of one.
fn declares(cursor: &TreeCursor<'_>, node: &Node<'_>) -> bool {
    let parent = node.parent().map(|p| p.kind()).unwrap_or_default();
    match cursor.field_name() {
        // Uses name their target with a `name` field too: Java `s.substring()`,
        // C# `a.Name`, Rust `use a::b::name`.
        Some("name") => !USE_PARENTS.iter().any(|p| parent.contains(p)),
        Some("pattern" | "declarator") => true,
        Some("left") => parent.contains("assignment") || parent.contains("declarator"),
        // A parameter's name, not its type (`String text`).
        Some("type") => false,
        _ => parent.contains("parameter") && !node.kind().contains("type"),
    }
}

/// Module specifiers, schema keys, tags and compiler options aren't human-facing text.
fn code_literal(grammar: &str, node: Node<'_>, field: Option<&str>, text: &str) -> bool {
    let Some(parent) = node.parent() else { return false };
    let source = |n: Node<'_>| &text[n.byte_range()];
    match grammar {
        "javascript" | "typescript" | "tsx" | "json" if field == Some("key") => {
            !source(node).contains(char::is_whitespace)
        }
        "javascript" | "typescript" | "tsx" => match parent.kind() {
            "import_statement" | "export_statement" | "import_require_clause" => field == Some("source"),
            "module" | "internal_module" => field == Some("name"),
            "arguments" if parent.named_child(0) == Some(node) => parent
                .parent()
                .and_then(|call| call.child_by_field_name("function"))
                .is_some_and(|f| matches!(source(f), "import" | "require" | "require.resolve")),
            _ => false,
        },
        "go" => matches!((parent.kind(), field), ("import_spec", Some("path")) | ("field_declaration", Some("tag"))),
        "c" | "cpp" | "objc" => parent.kind() == "preproc_include",
        "java" => {
            let mut p = parent;
            while matches!(
                p.kind(),
                "element_value_array_initializer" | "element_value_pair" | "annotation_argument_list"
            ) {
                let Some(next) = p.parent() else { return false };
                p = next;
            }
            p.kind() == "annotation"
                && p.child_by_field_name("name")
                    .is_some_and(|n| matches!(source(n), "SuppressWarnings" | "java.lang.SuppressWarnings"))
        }
        _ => false,
    }
}

/// Keep original byte offsets on both sides of every non-prose range.
fn without(mut r: SpellingRegion, holes: impl Iterator<Item = std::ops::Range<usize>>, out: &mut Vec<SpellingRegion>) {
    for hole in holes {
        if r.start < hole.start {
            out.push(SpellingRegion { end: hole.start, ..r });
        }
        r.start = hole.end;
    }
    if r.start < r.end {
        out.push(r);
    }
}

fn string_parts(grammar: &str, node: Node<'_>, text: &str, r: SpellingRegion, out: &mut Vec<SpellingRegion>) {
    // Rust's grammar leaves the format string intact. Restrict placeholders to formatting macros.
    if grammar == "rust"
        && let Some(args) = node.parent().filter(|p| p.kind() == "token_tree")
        && let Some(name) = args.parent().and_then(|p| p.child_by_field_name("macro"))
        && matches!(
            text[name.byte_range()].rsplit("::").next(),
            Some(
                "format" | "format_args" | "print" | "println" | "eprint" | "eprintln" | "write" | "writeln" | "panic"
            )
        )
    {
        static FORMAT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{\{|\{\w+(?::[^{}\n]*)?\}").unwrap());
        let holes = FORMAT.find_iter(&text[node.byte_range()]).map(|m| r.start + m.start()..r.start + m.end());
        without(r, holes, out);
        return;
    }
    let mut cursor = node.walk();
    // Grammars like tree-sitter-python wrap the prefix and the quotes in `string_start` /
    // `string_end` children; they are not prose, so carve them out like any other hole.
    let holes = node
        .named_children(&mut cursor)
        .filter(|c| {
            matches!(
                c.kind(),
                "template_substitution"
                    | "interpolation"
                    | "string_interpolation"
                    | "escape_sequence"
                    | "string_start"
                    | "string_end"
            )
        })
        .map(|c| c.byte_range());
    without(r, holes, out);
}

/// Code examples and documentation targets are independent of whether the file imports them.
fn documentation(r: SpellingRegion, text: &str, out: &mut Vec<SpellingRegion>) {
    let body = &text[r.start..r.end];
    if !body.contains(['@', '<', '`', ']', ':', '~']) && !body.contains("www.") {
        out.push(r);
        return;
    }
    static MARKUP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?s:```.*?```|~~~.*?~~~)|",
            r"(?s:<code>.*?</code>|<pre>.*?</pre>)|</?[a-zA-Z][^<>\n]*>|",
            r"\{@(?:link|linkplain|code|value)\s+[^}]*\}|",
            r"@(?:param|throws|exception|see)\s+(?:\{[^}]*\}\s*)?\S+|",
            r"(?::[\w:]+:)?`+[^`\n]+`+|\]\([^)\n]+\)|",
            r"\w+://\S+|www\.\S+|[\w.+-]+@[\w.-]+\.\w+"
        ))
        .unwrap()
    });
    let holes = MARKUP.find_iter(body).map(|m| r.start + m.start()..r.start + m.end());
    without(r, holes, out);
}

/// Match whole identifiers before camel-case splitting. Comments can precede their
/// symbols, so defer this until the walk has seen all declarations and uses.
fn comment_parts(
    regions: Vec<SpellingRegion>,
    names: &HashSet<&str>,
    text: &str,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<SpellingRegion>, TreeError> {
    if !regions.iter().any(|r| r.kind == SpellingKind::Comment) {
        return Ok(regions);
    }
    let mut out = Vec::with_capacity(regions.len());
    for (i, r) in regions.into_iter().enumerate() {
        if i % 256 == 0 && cancelled() {
            return Err(TreeError::Cancelled);
        }
        if r.kind != SpellingKind::Comment {
            out.push(r);
            continue;
        }
        let body = &text[r.start..r.end];
        let mut start = None;
        let holes = body.char_indices().chain(std::iter::once((body.len(), ' '))).filter_map(|(i, c)| {
            if c.is_alphanumeric() || matches!(c, '_' | '$') {
                start.get_or_insert(i);
                return None;
            }
            let s = start.take()?;
            names.contains(&body[s..i]).then_some(r.start + s..r.start + i)
        });
        without(r, holes, &mut out);
    }
    Ok(out)
}

/// Comments, string literals and declared names, for spell checking.
pub(crate) fn spelling_regions(
    grammar: &str,
    tree: &Tree,
    text: &str,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<SpellingRegion>, TreeError> {
    let mut out = Vec::new();
    let mut names = HashSet::new();
    let mut cursor = tree.walk();
    let mut visited = 0;
    loop {
        if visited % 1024 == 0 && cancelled() {
            return Err(TreeError::Cancelled);
        }
        visited += 1;
        let node = cursor.node();
        let literal = kind_of(&node);
        let region = |kind| SpellingRegion { start: node.start_byte(), end: node.end_byte(), kind, raw: false };
        match literal {
            Some(LiteralKind::Comment) => {
                // A fenced example can span several adjacent doc comments.
                let mut r = region(SpellingKind::Comment);
                if text[r.start..r.end].starts_with("///") || text[r.start..r.end].starts_with("//!") {
                    let prefix = &text[r.start..r.start + 3];
                    while let Some(next) = cursor.node().next_sibling()
                        && is_comment(next.kind())
                        && text[next.byte_range()].starts_with(prefix)
                        && text[r.end..next.start_byte()].trim().is_empty()
                        && cursor.goto_next_sibling()
                    {
                        r.end = next.end_byte();
                    }
                }
                documentation(r, text, &mut out);
            }
            Some(LiteralKind::String) => {
                let mut r = region(SpellingKind::String);
                r.raw = is_raw_string(&node, text);
                if grammar == "python"
                    && node.parent().is_some_and(|p| p.kind() == "expression_statement")
                    && text[node.byte_range()].contains('`')
                {
                    documentation(r, text, &mut out);
                } else if !code_literal(grammar, node, cursor.field_name(), text) {
                    string_parts(grammar, node, text, r, &mut out);
                }
            }
            None if node.is_named() && node.child_count() == 0 && is_name_leaf(node.kind()) => {
                names.insert(&text[node.byte_range()]);
                if declares(&cursor, &node) {
                    out.push(region(SpellingKind::Name));
                }
            }
            None => {}
        }
        if literal.is_none() && cursor.goto_first_child() {
            continue;
        }
        loop {
            if cursor.goto_next_sibling() {
                break;
            }
            if !cursor.goto_parent() {
                return comment_parts(out, &names, text, cancelled);
            }
        }
    }
}

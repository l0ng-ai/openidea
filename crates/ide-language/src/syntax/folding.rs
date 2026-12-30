//! Folding ranges: bracketed nodes, language block nodes, indentation bodies,
//! comment runs, import runs and `region` / `endregion` marker comments.

use super::grammars::Spec;
use crate::{FoldKind, FoldRange, LanguageConfig};
use tree_sitter::{Language, Node, Tree, TreeCursor};

const PAIRS: &[(&str, &str)] = &[("{", "}"), ("[", "]"), ("(", ")"), ("#{", "}"), ("${", "}"), ("@{", "}")];

struct Comment {
    start_row: usize,
    end_row: usize,
    own_line: bool,
    marker: Option<bool>,
}

const COMMENT: u8 = 1;
const FOLD_BODY: u8 = 2;
const FOLD_NODE: u8 = 4;
const IMPORT: u8 = 8;

/// Per-grammar classification of node kind ids, so the folding walk (which
/// visits every node) compares integers instead of kind name strings.
pub(crate) struct KindTable {
    flags: Vec<u8>,
    /// `1 + index into PAIRS` for opening bracket tokens, else 0.
    open: Vec<u8>,
    /// Bit `i` set when the kind closes `PAIRS[i]`.
    close: Vec<u8>,
}

impl KindTable {
    pub(crate) fn new(spec: &Spec, language: &Language) -> Self {
        let n = language.node_kind_count();
        let (mut flags, mut open, mut close) = (vec![0u8; n], vec![0u8; n], vec![0u8; n]);
        for id in 0..n {
            let Some(kind) = language.node_kind_for_id(id as u16) else { continue };
            let mut f = 0;
            if is_comment(kind) {
                f |= COMMENT;
            }
            if spec.fold_bodies.contains(&kind) {
                f |= FOLD_BODY;
            }
            if spec.fold_nodes.contains(&kind) {
                f |= FOLD_NODE;
            }
            if spec.imports.contains(&kind) {
                f |= IMPORT;
            }
            flags[id] = f;
            for (i, (o, c)) in PAIRS.iter().enumerate() {
                if kind == *o {
                    open[id] = i as u8 + 1;
                }
                if kind == *c {
                    close[id] |= 1 << i;
                }
            }
        }
        Self { flags, open, close }
    }

    fn has(&self, node: &Node, flag: u8) -> bool {
        self.flags.get(node.kind_id() as usize).is_some_and(|f| f & flag != 0)
    }

    /// [`bracket_pair`] by kind id.
    fn bracket_close_row(&self, node: &Node) -> Option<usize> {
        let count = node.child_count();
        if count < 2 {
            return None;
        }
        let first = node.child(0)?;
        let open = *self.open.get(first.kind_id() as usize)?;
        if open == 0 || first.is_named() {
            return None;
        }
        let last = node.child(count - 1)?;
        if last.is_named() || last.is_missing() {
            return None;
        }
        let close = *self.close.get(last.kind_id() as usize)?;
        (close & (1 << (open - 1)) != 0).then(|| last.start_position().row)
    }
}

#[derive(Default)]
pub(super) struct CommentTokens {
    line: Option<String>,
    block: Option<(String, String)>,
}

impl From<&LanguageConfig> for CommentTokens {
    fn from(config: &LanguageConfig) -> Self {
        Self { line: config.line_comment.clone(), block: config.block_comment.clone() }
    }
}

pub(super) fn folding(
    spec: &Spec,
    kinds: &KindTable,
    tree: &Tree,
    text: &str,
    tokens: &CommentTokens,
) -> Vec<FoldRange> {
    let mut out: Vec<FoldRange> = Vec::new();
    let mut comments: Vec<Comment> = Vec::new();
    let mut cursor = tree.walk();
    visit(&mut cursor, |node| {
        let (start, end) = (node.start_position().row, node.end_position().row);
        if node.is_named() && kinds.has(&node, COMMENT) {
            comments.push(Comment {
                start_row: start,
                end_row: last_content_row(&node, text),
                own_line: own_line(text, node.start_byte(), node.start_position().column),
                marker: region_marker(text.get(node.start_byte()..node.end_byte()).unwrap_or_default(), tokens),
            });
            return true;
        }
        // Some languages write documentation as a string-like node rather than a
        // lexical comment (Python docstrings, Elixir `@doc` / `@moduledoc`). The
        // generic comment pass above never sees those, so fold them as documentation.
        if node.is_named()
            && start != end
            && let Some(fold) = docstring_fold(spec, &node, kinds, text)
        {
            out.push(fold);
            return false;
        }
        if start != end && !spec.imports.is_empty() && node.named_child_count() > 1 {
            import_runs(kinds, node, text, &mut out);
        }
        // A one-line body still folds from its parent's header line (Python `def f():` + `return x`).
        if node.is_named() && kinds.has(&node, FOLD_BODY) {
            let header = node.parent().map_or(start, |p| p.start_position().row);
            push(&mut out, header.min(start), last_content_row(&node, text), FoldKind::Region);
            return true;
        }
        if start == end {
            // Nothing else on a single line folds; only comments inside can (see `may_hold_fold_comment`).
            return may_hold_fold_comment(kinds, &node, text, tokens);
        }
        if !node.is_named() {
            return true;
        }
        if spec.name == "go"
            && let Some(end) = go_compact_end(&node, text)
        {
            push(&mut out, start, end, FoldKind::Compact);
        } else if let Some(close_row) = kinds.bracket_close_row(&node) {
            push(&mut out, start, close_row, FoldKind::Region);
        } else if kinds.has(&node, FOLD_NODE) {
            push(&mut out, start, last_content_row(&node, text), FoldKind::Region);
        }
        true
    });
    comment_folds(&comments, &mut out);
    out.sort_by(|a, b| a.start_line.cmp(&b.start_line).then(b.end_line.cmp(&a.end_line)));
    out.dedup_by_key(|f| f.start_line);
    out
}

// Only join a single statement on the next line. Comments, blank lines and
// nested multi-line statements must keep their own lines.
fn go_compact_end(node: &Node, text: &str) -> Option<usize> {
    let start = node.start_position().row;
    let braced = match node.kind() {
        "block" => {
            let parent = node.parent()?;
            if parent.kind() != "if_statement"
                || parent.child_by_field_name("consequence") != Some(*node)
                || !go_error_guard(parent.child_by_field_name("condition")?, text)
            {
                return None;
            }
            true
        }
        "expression_case" | "type_case" | "communication_case" | "default_case" => false,
        _ => return None,
    };
    let body = node.named_child(node.named_child_count().checked_sub(1)?)?;
    if body.kind() != "statement_list" || body.named_child_count() != 1 {
        return None;
    }
    let header_end = body.prev_sibling()?;
    if header_end.kind() != if braced { "{" } else { ":" } || header_end.end_position().row != start {
        return None;
    }
    let statement = body.named_child(0)?;
    let position = statement.start_position();
    if statement.has_error()
        || statement.is_extra()
        || position.row != start + 1
        || statement.end_position().row != position.row
        || !own_line(text, statement.start_byte(), position.column)
        || !text.get(header_end.end_byte()..statement.start_byte())?.trim().is_empty()
    {
        return None;
    }
    let tail = text.get(statement.end_byte()..)?.split('\n').next()?.trim();
    if !matches!(tail, "" | ";") {
        return None;
    }
    let end = start + if braced { 2 } else { 1 };
    (!braced || node.end_position().row == end).then_some(end)
}

// Folding runs without Go type information. Recognize conventional error
// guards and leave other nil checks alone.
fn go_error_guard(condition: Node, text: &str) -> bool {
    if condition.kind() != "binary_expression"
        || !condition.child_by_field_name("operator").is_some_and(|op| op.kind() == "!=")
    {
        return false;
    }
    let (Some(left), Some(right)) = (condition.child_by_field_name("left"), condition.child_by_field_name("right"))
    else {
        return false;
    };
    let name = match (left.kind(), right.kind()) {
        ("identifier", "nil") => left,
        ("nil", "identifier") => right,
        _ => return false,
    };
    name.utf8_text(text.as_bytes()).is_ok_and(|name| name == "err" || name.ends_with("Err"))
}

fn push(out: &mut Vec<FoldRange>, start: usize, end: usize, kind: FoldKind) {
    if end > start {
        out.push(FoldRange { start_line: start as u32, end_line: end as u32, kind });
    }
}

/// Whether a comment inside single-line `node` can affect comment folds: an
/// own-line comment (it must start where `node` starts) or a region marker
/// (which counts wherever it is). Lets the walk skip most of the tree: a 2 MB
/// file has ~800k nodes, nearly all of them on a single line.
fn may_hold_fold_comment(kinds: &KindTable, node: &Node, text: &str, tokens: &CommentTokens) -> bool {
    if node.child_count() == 0 {
        return false;
    }
    let bytes = text.as_bytes().get(node.start_byte()..node.end_byte()).unwrap_or_default();
    if may_hold_region_marker(bytes, tokens)
        && (contains_ignore_case(bytes, b"region") || contains_ignore_case(bytes, b"editor-fold"))
    {
        return true;
    }
    if !own_line(text, node.start_byte(), node.start_position().column) {
        return false;
    }
    let mut first = node.child(0);
    while let Some(n) = first {
        if n.start_byte() != node.start_byte() {
            return false;
        }
        if kinds.has(&n, COMMENT) {
            return true;
        }
        first = n.child(0);
    }
    false
}

/// A region marker must start with a configured comment opener, so `bytes` can
/// only contain one when it holds the first byte of some opener. Falls back to
/// `true` (scan as before) when no non-empty opener is configured.
fn may_hold_region_marker(bytes: &[u8], tokens: &CommentTokens) -> bool {
    let openers = [tokens.line.as_deref(), tokens.block.as_ref().map(|(open, _)| open.as_str())];
    let mut configured = false;
    for open in openers.into_iter().flatten() {
        let Some(&first) = open.as_bytes().first() else {
            return true;
        };
        configured = true;
        if memchr::memchr(first, bytes).is_some() {
            return true;
        }
    }
    !configured
}

fn contains_ignore_case(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w.eq_ignore_ascii_case(needle))
}

/// Depth-first pre-order traversal; `f` returns whether to visit the node's children.
fn visit(cursor: &mut TreeCursor, mut f: impl FnMut(Node) -> bool) {
    loop {
        if f(cursor.node()) && cursor.goto_first_child() {
            continue;
        }
        loop {
            if cursor.goto_next_sibling() {
                break;
            }
            if !cursor.goto_parent() {
                return;
            }
        }
    }
}

pub(crate) fn is_comment(kind: &str) -> bool {
    kind.contains("comment") || kind == "Comment"
}

/// Folds a documentation string written as a non-comment node. Returns `None`
/// for every other node; the caller skips its subtree only on a match.
fn docstring_fold(spec: &Spec, node: &Node, kinds: &KindTable, text: &str) -> Option<FoldRange> {
    let multi_line = |n: &Node| n.start_position().row != n.end_position().row && kinds.has(n, FOLD_NODE);
    let range = |n: &Node| FoldRange {
        start_line: n.start_position().row as u32,
        end_line: last_content_row(n, text) as u32,
        kind: FoldKind::Comment,
    };
    match spec.name {
        // A bare string as the first statement of a module/class/function body.
        "python" if node.kind() == "expression_statement" => {
            let string = node.named_child(0)?;
            if string.kind() != "string" || !multi_line(&string) {
                return None;
            }
            let parent = node.parent()?;
            let mut cursor = parent.walk();
            if parent.named_children(&mut cursor).find(|c| !kinds.has(c, COMMENT)) != Some(*node) {
                return None;
            }
            Some(range(node))
        }
        // `@doc """…"""` / `@moduledoc """…"""`: an @-prefixed call whose
        // argument is a multi-line string (or a sigil like `~S"""`).
        "elixir" if node.kind() == "unary_operator" => {
            let operand = node.child_by_field_name("operand")?;
            if operand.kind() != "call" || !is_elixir_doc_attr(operand, text) {
                return None;
            }
            // The string is the argument of the attribute call: `@doc """…"""`
            // parses as unary_operator -> call(target: doc) -> arguments -> string.
            let mut cursor = operand.walk();
            let doc_string =
                operand.named_children(&mut cursor).find(|c| c.kind() == "arguments").and_then(|args| {
                    let mut args_cursor = args.walk();
                    args.named_children(&mut args_cursor).find(|c| multi_line(c))
                })?;
            if !matches!(doc_string.kind(), "string" | "sigil") {
                return None;
            }
            Some(range(&doc_string))
        }
        _ => None,
    }
}

/// Whether an Elixir `call` is `@doc` / `@moduledoc` / `@typedoc` (the documented
/// attributes that take a string argument).
fn is_elixir_doc_attr(call: Node, text: &str) -> bool {
    let Some(target) = call.child_by_field_name("target") else { return false };
    let name = text.get(target.byte_range()).unwrap_or_default();
    if target.kind() != "identifier" {
        return false;
    }
    matches!(name, "doc" | "moduledoc" | "typedoc")
}

/// Row of the closing token when `node` is delimited by a matching bracket pair.
pub(crate) fn bracket_pair<'t>(node: &Node<'t>) -> Option<(Node<'t>, Node<'t>)> {
    let count = node.child_count();
    if count < 2 {
        return None;
    }
    let first = node.child(0)?;
    let last = node.child(count - 1)?;
    if first.is_named() || last.is_named() || last.is_missing() {
        return None;
    }
    PAIRS.iter().any(|&(o, c)| first.kind() == o && last.kind() == c).then_some((first, last))
}

/// Last row with content; nodes ending at column 0 (trailing newline) end one row earlier.
/// Last row holding non-whitespace content of `node` (many nodes swallow trailing blank lines).
fn last_content_row(node: &Node, text: &str) -> usize {
    let (s, e) = (node.start_byte(), node.end_byte());
    let Some(t) = text.get(s..e) else { return node.end_position().row };
    let trailing = &t[t.trim_end().len()..];
    let newlines = trailing.bytes().filter(|&b| b == b'\n').count();
    node.end_position().row.saturating_sub(newlines).max(node.start_position().row)
}

/// `column` is the byte column of `byte` (from tree-sitter), so finding the
/// line start does not scan back through long lines.
fn own_line(text: &str, byte: usize, column: usize) -> bool {
    let line_start = byte.saturating_sub(column);
    text.as_bytes().get(line_start..byte).is_none_or(|s| s.iter().rev().all(u8::is_ascii_whitespace))
}

/// `Some(true)` for a region start marker, `Some(false)` for an end marker.
/// Strip whole configured delimiters, preserving the `<` in editor-fold tags.
pub(super) fn region_marker(comment: &str, tokens: &CommentTokens) -> Option<bool> {
    let comment = comment.trim();
    let body = if let Some((open, close)) = &tokens.block
        && let Some(body) = comment.strip_prefix(open.as_str())
    {
        let body = body.trim_end().strip_suffix(close.as_str())?;
        if open == "/*" { body.trim_start_matches('*') } else { body }
    } else if let Some(open) = &tokens.line
        && let Some(body) = comment.strip_prefix(open.as_str())
    {
        match open.as_str() {
            "//" => body.trim_start_matches('/'),
            ";" => body.trim_start_matches(';'),
            _ => body,
        }
    } else {
        return None;
    };
    let body = body.trim();
    if body.contains(['\n', '\r']) {
        return None;
    }
    let lower = body.to_ascii_lowercase();
    let region = lower.strip_prefix('#').unwrap_or(&lower);
    let boundary = |tail: &str| !tail.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_');
    if region.strip_prefix("endregion").is_some_and(boundary)
        || lower
            .strip_prefix("</editor-fold")
            .and_then(|tail| tail.strip_suffix('>'))
            .is_some_and(|tail| tail.trim().is_empty())
    {
        Some(false)
    } else if region.strip_prefix("region").is_some_and(boundary)
        || lower.strip_prefix("<editor-fold").is_some_and(|tail| boundary(tail) && tail.contains('>'))
    {
        Some(true)
    } else {
        None
    }
}

/// Languages without a bundled grammar still support own-line custom markers.
pub(super) fn custom_folding(text: &str, tokens: &CommentTokens) -> Vec<FoldRange> {
    let comments: Vec<_> = text
        .lines()
        .enumerate()
        .filter_map(|(row, line)| {
            let marker = region_marker(line, tokens)?;
            Some(Comment { start_row: row, end_row: row, own_line: true, marker: Some(marker) })
        })
        .collect();
    let mut out = Vec::new();
    comment_folds(&comments, &mut out);
    out.sort_by_key(|f| f.start_line);
    out
}

fn comment_folds(comments: &[Comment], out: &mut Vec<FoldRange>) {
    let mut regions: Vec<usize> = Vec::new();
    let mut run: Option<(usize, usize)> = None;
    let flush = |run: &mut Option<(usize, usize)>, out: &mut Vec<FoldRange>| {
        if let Some((s, e)) = run.take() {
            push(out, s, e, FoldKind::Comment);
        }
    };
    for c in comments {
        match c.marker {
            Some(true) => {
                flush(&mut run, out);
                regions.push(c.start_row);
                continue;
            }
            Some(false) => {
                flush(&mut run, out);
                if let Some(start) = regions.pop() {
                    push(out, start, c.end_row, FoldKind::Region);
                }
                continue;
            }
            None => {}
        }
        if c.start_row != c.end_row {
            flush(&mut run, out);
            push(out, c.start_row, c.end_row, FoldKind::Comment);
            continue;
        }
        if !c.own_line {
            flush(&mut run, out);
            continue;
        }
        match &mut run {
            Some((_, e)) if c.start_row == *e + 1 => *e = c.end_row,
            _ => {
                flush(&mut run, out);
                run = Some((c.start_row, c.end_row));
            }
        }
    }
    flush(&mut run, out);
}

fn import_runs(kinds: &KindTable, node: Node, text: &str, out: &mut Vec<FoldRange>) {
    let mut cursor = node.walk();
    let mut run: Option<(usize, usize)> = None;
    for child in node.named_children(&mut cursor) {
        if kinds.has(&child, IMPORT) {
            let (s, e) = (child.start_position().row, last_content_row(&child, text));
            run = Some(match run {
                Some((rs, _)) => (rs, e),
                None => (s, e),
            });
        } else if kinds.has(&child, COMMENT) {
            continue;
        } else if let Some((s, e)) = run.take() {
            push(out, s, e, FoldKind::Imports);
        }
    }
    if let Some((s, e)) = run {
        push(out, s, e, FoldKind::Imports);
    }
}

//! Node lookup, expressions, statements and syntax errors.

use crate::types::{ExpressionAt, NodeAt, StructuralRanges, SyntaxError, SyntaxErrorKind, SyntaxErrors, SyntaxNode};
use crate::{Ctx, MAX_SYNTAX_ERRORS, StructureResult};
use ide_core::{Pos, Range};
use tree_sitter::Node;

pub(crate) fn node_at(cx: &Ctx, range: Range) -> Option<NodeAt> {
    let (a, b) = cx.lines.bytes(range);
    let root = cx.tree.root_node();
    let node = root.named_descendant_for_byte_range(a, b)?;
    let mut ancestors = Vec::new();
    let mut cur = node.parent();
    while let Some(n) = cur {
        ancestors.push(cx.node(&n));
        cur = n.parent();
    }
    Some(NodeAt { node: cx.node(&node), ancestors })
}

/// Trims whitespace off a byte span (keeps an empty span where it is).
fn trim(text: &str, a: usize, b: usize) -> (usize, usize) {
    let s = &text[a..b];
    let lead = s.len() - s.trim_start().len();
    if lead == s.len() {
        return (a, a);
    }
    (a + lead, b - (s.len() - s.trim_end().len()))
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

/// Characters that can end an expression (`foo|)`, `new ArrayList<>()|`, `arr[0]|`, `"a"|`, `{a}|`).
fn is_expr_end(c: char) -> bool {
    is_word(c) || matches!(c, ')' | ']' | '}' | '"' | '\'' | '`')
}

/// The byte a caret query should probe: the char after the caret, or the one
/// before it when the caret sits right after a word or closing delimiter
/// (`foo|)`, `new ArrayList<>()|`).
fn probe(text: &str, b: usize) -> usize {
    let after = text[b..].chars().next();
    let before = text[..b].chars().next_back();
    match (after, before) {
        (Some(c), Some(p)) if !is_word(c) && is_expr_end(p) => b - p.len_utf8(),
        (None, Some(p)) => b - p.len_utf8(),
        _ => b,
    }
}

fn expression_at_byte<'t>(cx: &Ctx<'t>, byte: usize) -> Option<Node<'t>> {
    let text = cx.text();
    let end = (byte + text[byte..].chars().next().map_or(0, char::len_utf8)).min(text.len());
    let node = cx.tree.root_node().named_descendant_for_byte_range(byte, end.max(byte))?;
    enclosing_expression(cx, node)
}

fn expression_at_caret<'t>(cx: &Ctx<'t>, byte: usize) -> Option<Node<'t>> {
    let text = cx.text();
    let p = probe(text, byte);
    let expr = expression_at_byte(cx, p);
    if p != byte {
        return expr.or_else(|| (byte < text.len()).then(|| expression_at_byte(cx, byte)).flatten());
    }
    if expr.is_some() && text[byte..].chars().next().is_some_and(is_word) {
        return expr;
    }
    let Some(prev) = text[..byte].chars().next_back().filter(|c| !c.is_whitespace()) else {
        return expr;
    };
    let left = expression_at_byte(cx, byte - prev.len_utf8());
    match (expr, left) {
        (None, left) => left,
        (Some(right), Some(left))
            if left.end_byte() == byte
                && left.start_byte() >= right.start_byte()
                && left.end_byte() <= right.end_byte()
                && left != right =>
        {
            Some(left)
        }
        (right, _) => right,
    }
}

pub(crate) fn expression_at(cx: &Ctx, range: Range) -> ExpressionAt {
    let text = cx.text();
    let (a, b) = cx.lines.bytes(range);
    let (a, b) = trim(text, a, b);
    let root = cx.tree.root_node();
    let (expression, exact) = if a == b {
        (expression_at_caret(cx, a), false)
    } else {
        match root.named_descendant_for_byte_range(a, b) {
            Some(node) => {
                // Outermost expression with exactly the selected span, else the innermost enclosing one.
                let mut exact = None;
                let mut cur = Some(node);
                while let Some(n) = cur {
                    if n.start_byte() != a || n.end_byte() != b {
                        break;
                    }
                    if cx.kinds.is_expression(&n) {
                        exact = Some(n);
                    }
                    cur = n.parent();
                }
                match exact {
                    Some(n) => (Some(n), true),
                    None => (enclosing_expression(cx, node), false),
                }
            }
            None => (None, false),
        }
    };
    let anchor = expression.or_else(|| root.named_descendant_for_byte_range(a, b));
    let statement = anchor.and_then(|n| statement_of(cx, n));
    let mut candidates = Vec::new();
    let mut function_boundary = None;
    if let Some(e) = expression {
        let mut cur = Some(e);
        while let Some(n) = cur {
            if Some(n) == statement || statement.is_some_and(|s| s.parent() == Some(n)) {
                break;
            }
            if function_boundary.is_none() && n != e && cx.kinds.is_function_like(&n) {
                function_boundary = Some(n);
            }
            if function_boundary.is_none() && cx.kinds.is_expression(&n) {
                candidates.push(cx.node(&n));
            }
            cur = n.parent();
        }
        // An expression statement's own expression (`foo(x)` in `foo(x);`) is a candidate too.
        if let Some(s) = statement
            && cx.kinds.is_expression(&s)
            && function_boundary.is_none()
            && !candidates.iter().any(|c| c.range == cx.range(&s))
        {
            candidates.push(cx.node(&s));
        }
    }
    let has_error = statement.or(expression).is_some_and(|n| n.has_error());
    ExpressionAt {
        expression: expression.map(|n| cx.node(&n)),
        exact,
        candidates,
        block: statement.and_then(|s| s.parent()).map(|n| cx.node(&n)),
        statement: statement.map(|n| cx.node(&n)),
        function_boundary: function_boundary.map(|n| cx.node(&n)),
        has_error,
    }
}

fn enclosing_expression<'t>(cx: &Ctx, node: Node<'t>) -> Option<Node<'t>> {
    let mut cur = Some(node);
    while let Some(n) = cur {
        if cx.kinds.is_expression(&n) {
            return Some(n);
        }
        // Do not climb out of the statement.
        if n.parent().is_some_and(|p| cx.kinds.is_statement_in(&n, &p)) {
            return None;
        }
        cur = n.parent();
    }
    None
}

/// Nearest ancestor-or-self that is a statement of a block.
fn statement_of<'t>(cx: &Ctx, node: Node<'t>) -> Option<Node<'t>> {
    statement_or_clause_of(cx, node, false)
}

/// Like [`statement_of`], but a branch (`LangKinds::clauses`) reached from its header counts too.
fn statement_or_clause_of<'t>(cx: &Ctx, node: Node<'t>, clauses: bool) -> Option<Node<'t>> {
    let mut cur = Some(node);
    while let Some(n) = cur {
        let parent = n.parent()?;
        if n.is_named() && !n.is_extra() && (cx.kinds.is_statement_in(&n, &parent) || clauses && cx.kinds.is_clause(&n))
        {
            return Some(n);
        }
        cur = Some(parent);
    }
    None
}

/// The neighbouring statement; a branch's neighbours are the other branches (not the `switch` subject),
/// and a statement's never are (the `rescue` after the last statement of a `begin`), nor is a header.
fn statement_sibling<'t>(cx: &Ctx, node: Node<'t>, next: bool) -> Option<Node<'t>> {
    let s = sibling(node, next)?;
    if !cx.kinds.is_clause(&node) && !cx.kinds.is_statement_in(&s, &s.parent()?) {
        return None;
    }
    let stays = |n: &Node| cx.kinds.is_fixed_clause(n) || cx.kinds.is_open_clause(n);
    let fixed = stays(&node) || stays(&s);
    (!fixed && cx.kinds.is_clause(&node) == cx.kinds.is_clause(&s)).then_some(s)
}

/// Whether the `fi`, or the next branch, of a shell `if` follows its statement `node` on the same line.
fn ends_branch_line(cx: &Ctx, node: Node) -> bool {
    let mut row = node.end_position().row;
    std::iter::successors(node.next_sibling(), Node::next_sibling)
        .take_while(|n| n.start_position().row == std::mem::replace(&mut row, n.end_position().row))
        .any(|n| n.kind() == "fi" || cx.kinds.is_branch(&n))
}

/// Nearest ancestor-or-self that is a direct named child of a class body or the file.
fn declaration_of<'t>(cx: &Ctx, node: Node<'t>) -> Option<Node<'t>> {
    let mut cur = Some(node);
    while let Some(n) = cur {
        let parent = n.parent()?;
        if n.is_named() && !n.is_extra() && cx.kinds.is_member_container(&parent) {
            return Some(n);
        }
        cur = Some(parent);
    }
    None
}

fn sibling<'t>(node: Node<'t>, next: bool) -> Option<Node<'t>> {
    let mut cur = if next { node.next_named_sibling() } else { node.prev_named_sibling() };
    while let Some(n) = cur {
        if !n.is_extra() {
            return Some(n);
        }
        cur = if next { n.next_named_sibling() } else { n.prev_named_sibling() };
    }
    None
}

/// The terminators of the Ruby heredocs opened on the last line of `node`.
fn heredoc_terminators<'a>(text: &'a str, node: Node) -> Vec<&'a str> {
    let row = node.end_position().row;
    let mut out = Vec::new();
    let mut stack = vec![node];
    while let Some(n) = stack.pop() {
        if n.kind() == "heredoc_beginning" && n.start_position().row == row {
            let name = text[n.byte_range()].trim_start_matches("<<").trim_start_matches(['~', '-']);
            out.push(name.trim_matches(['"', '\'', '`']));
        } else if n.kind() != "heredoc_body" && n.end_position().row == row {
            stack.extend((0..n.child_count()).rev().filter_map(|i| n.child(i)));
        }
    }
    out
}

/// Whether `text` opens a heredoc with the terminator `name`.
fn opens_heredoc(text: &str, name: &str) -> bool {
    text.match_indices("<<").any(|(i, _)| {
        let tag = text[i + 2..].trim_start_matches(['~', '-']).trim_start_matches(['"', '\'', '`']);
        tag.strip_prefix(name).is_some_and(|rest| !rest.starts_with(is_word))
    })
}

/// The texts of the Ruby heredocs opened on the last line of `node`: the grammar puts them after the
/// statement. It has no error for a text without its terminator, which runs to the end of the file or to
/// the terminator of a later heredoc: such a text is left out, like those after it.
fn heredoc_texts<'t>(cx: &Ctx, node: Node<'t>) -> Vec<Node<'t>> {
    let row = node.end_position().row;
    let texts: Vec<Node> = std::iter::successors(node.next_named_sibling(), |n| n.next_named_sibling())
        .take_while(Node::is_extra)
        .filter(|n| n.kind() == "heredoc_body")
        .collect();
    // Most statements have none: don't look for openers then.
    if texts.first().is_none_or(|t| t.start_position().row != row) {
        return Vec::new();
    }
    // The first texts belong to the statements before it on the line.
    let shared = std::iter::successors(node.prev_named_sibling(), |n| n.prev_named_sibling())
        .take_while(|n| n.end_position().row == row)
        .any(|n| !heredoc_terminators(cx.text(), n).is_empty());
    if shared {
        return Vec::new();
    }
    let closed = |(t, name): &(Node, &str)| {
        let text = &cx.text()[t.byte_range()];
        text.lines().last().is_some_and(|l| l.trim() == *name) && !opens_heredoc(text, name)
    };
    texts.into_iter().zip(heredoc_terminators(cx.text(), node)).take_while(closed).map(|(t, _)| t).collect()
}

/// For a `node` in a heredoc text that follows its statement, the first node on the line that opens the
/// heredoc; otherwise, and in a statement inside the text (a block in `#{…}`), `node` itself.
fn heredoc_opener<'t>(cx: &Ctx<'t>, node: Node<'t>) -> Node<'t> {
    let mut cur = Some(node);
    while let Some(n) = cur {
        let parent = n.parent();
        if n.is_named() && parent.is_some_and(|p| cx.kinds.is_block(&p)) {
            let owner = if n.kind() == "heredoc_body" { sibling(n, false) } else { None };
            return owner
                .filter(|s| heredoc_texts(cx, *s).contains(&n))
                .and_then(|s| {
                    let line = cx.text()[..s.end_byte()].rfind('\n').map_or(0, |i| i + 1);
                    leaf_at(cx, code_probe(cx.text(), line))
                })
                .unwrap_or(node);
        }
        cur = parent;
    }
    node
}

/// `node` up to the end of the heredoc texts it opens.
fn with_heredocs(cx: &Ctx, node: Node) -> SyntaxNode {
    let mut out = cx.node(&node);
    for text in heredoc_texts(cx, node) {
        out.range.end = cx.range(&text).end;
        out.has_error |= text.has_error();
    }
    out
}

/// The smallest node over the character at `b`.
fn leaf_at<'t>(cx: &Ctx<'t>, b: usize) -> Option<Node<'t>> {
    let end = b + cx.text()[b..].chars().next().map_or(0, char::len_utf8);
    cx.tree.root_node().descendant_for_byte_range(b, end)
}

/// The first code byte on the line at/after `b` (or before it at a line end).
fn code_probe(text: &str, b: usize) -> usize {
    let rest = &text[b..];
    let line = rest.split('\n').next().unwrap_or("");
    if let Some(i) = line.find(|c: char| !c.is_whitespace()) {
        return b + i;
    }
    let start = text[..b].rfind('\n').map_or(0, |i| i + 1);
    match text[start..b].char_indices().rev().find(|(_, c)| !c.is_whitespace()) {
        Some((i, _)) => start + i,
        None => b,
    }
}

pub(crate) fn structural_ranges(cx: &Ctx, pos: Pos) -> StructuralRanges {
    let b = code_probe(cx.text(), cx.lines.byte(pos));
    let Some(node) = leaf_at(cx, b) else { return StructuralRanges::default() };
    let node = heredoc_opener(cx, node);
    let mut statement = statement_or_clause_of(cx, node, true);
    // Such a line can't be told apart from the `if`, which stands for it then.
    while let Some(s) = statement.filter(|s| ends_branch_line(cx, *s)) {
        statement = s.parent().and_then(|p| statement_or_clause_of(cx, p, true));
    }
    let declaration = declaration_of(cx, node);
    StructuralRanges {
        selection: Vec::new(),
        prev_statement: statement.and_then(|s| statement_sibling(cx, s, false)).map(|n| with_heredocs(cx, n)),
        next_statement: statement.and_then(|s| statement_sibling(cx, s, true)).map(|n| with_heredocs(cx, n)),
        block: statement.and_then(|s| s.parent()).map(|n| cx.node(&n)),
        statement: statement.map(|n| with_heredocs(cx, n)),
        prev_declaration: declaration.and_then(|s| sibling(s, false)).map(|n| with_heredocs(cx, n)),
        next_declaration: declaration.and_then(|s| sibling(s, true)).map(|n| with_heredocs(cx, n)),
        declaration: declaration.map(|n| with_heredocs(cx, n)),
    }
}

// tree-sitter-html excludes `>` and bare `&` from text. Recovery can tokenize the
// rest as attribute punctuation. Keep broken markup and malformed numeric references.
fn is_html_text_error(cx: &Ctx, node: Node) -> bool {
    cx.grammar == "html"
        && cx.text()[node.byte_range()].starts_with(['>', '&'])
        && node.parent().is_some_and(|p| matches!(p.kind(), "element" | "document"))
        && node.children(&mut node.walk()).all(|child| match child.kind() {
            ">" | "=" | "'" | "\"" | "comment" => true,
            "ERROR" => child.child_count() == 0 && !cx.text()[child.byte_range()].contains("&#"),
            _ => false,
        })
}

pub(crate) fn syntax_errors(cx: &Ctx) -> StructureResult<SyntaxErrors> {
    let text = cx.text();
    let mut out = SyntaxErrors::default();
    let root = cx.tree.root_node();
    if !root.has_error() {
        return Ok(out);
    }
    let mut cursor = root.walk();
    let mut visited = 0usize;
    'walk: loop {
        let node = cursor.node();
        visited += 1;
        if visited.is_multiple_of(4096) {
            cx.check()?;
        }
        let mut descend = node.has_error();
        if node.is_missing() {
            let expected = node.kind().to_owned();
            let at = cx.lines.pos(node.start_byte());
            out.errors.push(SyntaxError {
                kind: SyntaxErrorKind::Missing,
                range: Range::point(at),
                message: format!("missing `{expected}`"),
                expected: Some(expected),
            });
            descend = false;
        } else if node.is_error() {
            if !is_html_text_error(cx, node) {
                let snippet: String = text[node.byte_range()].split_whitespace().collect::<Vec<_>>().join(" ");
                let snippet: String = snippet.chars().take(32).collect();
                out.errors.push(SyntaxError {
                    kind: SyntaxErrorKind::Unexpected,
                    range: cx.range(&node),
                    message: if snippet.is_empty() { "syntax error".into() } else { format!("unexpected `{snippet}`") },
                    expected: None,
                });
            }
            descend = false;
        }
        if out.errors.len() > MAX_SYNTAX_ERRORS {
            out.errors.truncate(MAX_SYNTAX_ERRORS);
            out.truncated = true;
            break;
        }
        if descend && cursor.goto_first_child() {
            continue;
        }
        loop {
            if cursor.goto_next_sibling() {
                continue 'walk;
            }
            if !cursor.goto_parent() {
                break 'walk;
            }
        }
    }
    Ok(out)
}

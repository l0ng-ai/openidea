//! Source-preserving formatting for Python examples in Markdown.
//!
//! Keep literal text and punctuation intact, even when the last statement is incomplete.
use ide_core::{LanguageId, Range, TextEdit};
use ide_language::Syntax;
use ide_text::Document;
use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;

#[derive(Clone, Copy, Default)]
pub(super) struct EqualsSpacing {
    pub keyword_argument: bool,
    pub named_parameter: bool,
}

struct Continuation {
    opening: usize,
    hanging: bool,
    pattern: bool,
    closing: bool,
    extra: usize,
}

#[derive(Clone, Copy)]
struct WrapGroup {
    wrap_first: bool,
    opening: usize,
    end: usize,
    extra: usize,
    escaped: bool,
    multiline: bool,
    before_clause: Option<usize>,
}

struct Token<'a> {
    text: &'a str,
    bytes: std::ops::Range<usize>,
    kind: &'static str,
    parent: &'static str,
    level: Option<usize>,
    starts_suite: bool,
    inside_delimiters: bool,
    continuation: Option<Continuation>,
    alternative_anchor: Option<usize>,
    wrap: Option<WrapGroup>,
}

struct WrapPoint {
    bytes: std::ops::Range<usize>,
    group: WrapGroup,
    before: usize,
    after: usize,
    first: bool,
    multiline_first_item: bool,
}

#[derive(Default)]
struct Lines {
    measured_to: usize,
    raw_column: usize,
    growth: isize,
    indent: usize,
    explicit_base: Option<usize>,
    anchors: BTreeMap<usize, (usize, usize)>,
    hanging: BTreeMap<usize, usize>,
    candidates: Vec<WrapPoint>,
}

impl Lines {
    fn column(&mut self, source: &str, at: usize, tab: usize) -> usize {
        self.raw_column += classic_columns(&source[self.measured_to..at], tab);
        self.measured_to = at;
        self.raw_column.saturating_add_signed(self.growth)
    }

    fn new_line(&mut self, at: usize, indentation: usize) {
        self.measured_to = at;
        self.raw_column = 0;
        self.growth = indentation as isize;
        self.indent = indentation;
        self.candidates.clear();
    }

    fn continuation_width(&self, c: &Continuation, indent: usize) -> Option<usize> {
        let &(base, aligned) = self.anchors.get(&c.opening)?;
        if c.hanging || self.hanging.contains_key(&c.opening) {
            let base = self.hanging.get(&c.opening).copied().unwrap_or(base);
            Some(if c.closing { base } else { base + c.extra * indent })
        } else {
            Some(aligned)
        }
    }

    fn wrap(
        &mut self,
        column: usize,
        at: usize,
        margin: usize,
        indent: usize,
        origins: &BTreeMap<usize, usize>,
    ) -> Option<(WrapPoint, usize)> {
        if column <= margin {
            return None;
        }
        // Prefer a boundary in the outer expression before splitting a nested
        // argument. If the overflow is in a suffix or comment, use the last
        // fitting boundary. An indivisible argument may still be overlong.

        let mut fitting = None;
        let mut first_fitting = None;
        let mut multiline_first = None;
        let mut clause_alternative = None;
        let mut overlong = None;
        for (i, c) in self.candidates.iter().enumerate() {
            let &(base, aligned) = self.anchors.get(&c.group.opening)?;
            let width = if c.first || c.group.escaped || self.hanging.contains_key(&c.group.opening) {
                self.hanging.get(&c.group.opening).copied().unwrap_or(base) + c.group.extra * indent
            } else {
                aligned
            };
            if width >= c.after && !(c.first && c.group.wrap_first) {
                continue;
            }
            if c.before <= margin && !c.first {
                let contains = at < c.group.end;
                let rank = (contains, if contains { c.group.end - c.group.opening } else { 0 }, i);
                if fitting.is_none_or(|(best, _)| rank > best) {
                    fitting = Some((rank, width));
                }
            } else if c.first {
                first_fitting = Some((i, width));
                // Keep a comprehension clause intact when its call can carry the break.
                if let Some(clause) = c.group.before_clause
                    && (clause == c.group.opening || at <= c.group.end)
                {
                    clause_alternative = Some((clause, i, width));
                }
                if c.multiline_first_item && multiline_first.is_none() {
                    multiline_first = Some((i, width));
                }
            } else if overlong.is_none() {
                overlong = Some((i, width));
            }
        }
        let (index, width) = fitting
            .map(|((_, _, i), width)| match clause_alternative {
                Some((clause, index, width)) if clause == self.candidates[i].group.opening => (index, width),
                _ => (i, width),
            })
            .or(multiline_first)
            .or(first_fitting)
            .or(overlong)?;
        let chosen = self.candidates.drain(..=index).next_back()?;
        let delta = width as isize - chosen.after as isize;
        if chosen.first {
            self.hanging.insert(chosen.group.opening, width.saturating_sub(chosen.group.extra * indent));
        }
        for (&opening, anchor) in self.anchors.range_mut(chosen.bytes.end..) {
            if opening >= at {
                break;
            }
            // Moving the delimiter does not move a receiver before the break.
            if origins.get(&opening).is_none_or(|&start| start >= chosen.bytes.end) {
                anchor.0 = width;
            }
            anchor.1 = anchor.1.saturating_add_signed(delta);
        }
        for candidate in &mut self.candidates {
            candidate.before = candidate.before.saturating_add_signed(delta);
            candidate.after = candidate.after.saturating_add_signed(delta);
        }
        self.growth += delta;
        self.indent = width;
        Some((chosen, width))
    }
}

fn classic_columns(text: &str, tab: usize) -> usize {
    // The classic style counts CJK ideographic blocks and kana as two
    // columns, other code points as one. Offsets and the current token's
    // own length are still in UTF-16.
    text.chars()
        .map(|c| match c {
            '\t' => tab,
            '\u{3040}'..='\u{30ff}' | '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}' | '\u{f900}'..='\u{faff}' => 2,
            _ => 1,
        })
        .sum()
}

fn wrappable(kind: &str) -> bool {
    matches!(kind, "argument_list" | "parameters" | "list" | "set" | "tuple" | "dictionary")
}

fn pattern_group(kind: &str) -> bool {
    matches!(kind, "tuple_pattern" | "list_pattern" | "dict_pattern" | "class_pattern")
}

fn comprehension(kind: &str) -> bool {
    matches!(kind, "list_comprehension" | "set_comprehension" | "dictionary_comprehension" | "generator_expression")
}

/// `None` means the snippet needs the ordinary language formatter; an empty
/// vector means this formatter owns the snippet and found nothing to change.
#[allow(clippy::too_many_arguments)]
pub(super) fn edits(
    syntax: &Syntax,
    language: &LanguageId,
    document: &Document,
    source: &str,
    margin: u32,
    indent: usize,
    equals_spacing: EqualsSpacing,
    selection: Option<Range>,
    deadline: Option<Instant>,
) -> Option<Vec<TextEdit>> {
    let cancelled = || deadline.is_some_and(|deadline| Instant::now() >= deadline);
    if cancelled() {
        return None;
    }
    if selection.as_ref().is_some_and(|range| range.start == range.end) {
        return Some(Vec::new());
    }
    // The parser and Python can disagree on the width of leading tabs and
    // form feeds. An unchanged parser tree is not proof that reindenting
    // those suites preserves their membership. Indent only inside delimiters.
    let preserve_layout =
        source.lines().any(|line| line.bytes().find(|&b| b != b' ').is_some_and(|b| matches!(b, b'\t' | b'\x0c')));
    let parsed = syntax
        .with_parsed(language, source, &cancelled, |parsed| {
            let root = parsed.tree.root_node();
            // A fence can be a fragment of a larger, already indented suite.
            // Without its enclosing syntax there is no safe base indentation.
            if root.named_children(&mut root.walk()).any(|n| {
                let before = source[..n.start_byte()].rsplit('\n').next().unwrap_or_default();
                n.kind() != "comment" && !before.is_empty() && before.bytes().all(|b| matches!(b, b' ' | b'\t'))
            }) {
                return None;
            }
            let mut cursor = root.walk();
            let mut ancestors = vec![root];
            ancestors.clear();
            let mut tokens = Vec::new();
            let mut breaks = BTreeMap::new();
            let mut max_feeds = BTreeMap::new();
            let mut suite_headers = BTreeMap::new();
            let mut delimiters = BTreeMap::new();
            // Later pieces of a call may need the first receiver's line or column.
            let mut origins = BTreeMap::new();
            let mut value_keys = BTreeMap::new();
            loop {
                if cancelled() {
                    return None;
                }
                let node = cursor.node();
                let kind = node.kind();
                let parent_node = ancestors.last().copied();
                let parent = parent_node.map_or("", |p| p.kind());
                let subscript_open = parent == "subscript" && kind == "[";
                // The receiver and its bracket can move onto different lines even
                // when both initially appear on the same line.
                if let Some(p) = parent_node.filter(|_| subscript_open) {
                    origins.insert(node.start_byte(), p.start_byte());
                } else if let Some(p) = parent_node
                    && node.start_position().row > p.start_position().row
                    && ((kind == "argument_list" && parent == "call")
                        || (kind == "string"
                            && parent == "concatenated_string"
                            && ancestors
                                .iter()
                                .rev()
                                .take_while(|n| n.kind() != "block")
                                .any(|n| n.kind() == "argument_list")))
                {
                    origins.insert(node.start_byte(), p.start_byte());
                }
                if kind == "pair"
                    && parent == "dictionary"
                    && let Some(value) = node.child_by_field_name("value")
                    && value.start_position().row > node.start_position().row
                    && !ancestors.iter().any(|a| a.kind() == "string")
                {
                    value_keys.insert(value.start_byte(), node.start_byte());
                }
                if matches!(parent, "module" | "block") && node.is_named() && !node.is_extra() {
                    let mut boundary = node.start_byte();
                    let mut sibling = node.prev_named_sibling();
                    while let Some(comment) = sibling.filter(|n| n.kind() == "comment") {
                        if comment.start_position().column == node.start_position().column {
                            boundary = comment.start_byte();
                        }
                        sibling = comment.prev_named_sibling();
                    }
                    if let Some(previous) = sibling {
                        max_feeds.insert(boundary, 2usize);
                        let declaration =
                            |kind| matches!(kind, "class_definition" | "function_definition" | "decorated_definition");
                        let import = |kind| {
                            matches!(kind, "import_statement" | "import_from_statement" | "future_import_statement")
                        };
                        let follows_dunder = || {
                            if previous.kind() != "expression_statement" {
                                return false;
                            }
                            let Some(assignment) = previous.named_child(0).filter(|n| n.kind() == "assignment") else {
                                return false;
                            };
                            assignment.child_by_field_name("right").is_some_and(|n| n.kind() != "assignment")
                                && assignment
                                    .child_by_field_name("left")
                                    .filter(|n| n.kind() == "identifier")
                                    .is_some_and(|n| {
                                        let name = &source[n.byte_range()];
                                        name.len() > 4 && name.starts_with("__") && name.ends_with("__")
                                    })
                        };
                        if declaration(kind) || declaration(previous.kind()) {
                            breaks.insert(boundary, if parent == "module" { 3usize } else { 2 });
                        } else if parent == "module"
                            && (import(previous.kind()) && !import(kind) || import(kind) && follows_dunder())
                        {
                            breaks.insert(boundary, 2usize);
                        } else if !root.has_error()
                            && node.prev_sibling().is_some_and(|s| s.kind() == ";")
                            && parent_node.is_some_and(|p| {
                                p.kind() == "module"
                                    || p.prev_sibling().is_some_and(|s| s.end_position().row < p.start_position().row)
                            })
                        {
                            // A block that starts on its header line is an inline suite.
                            breaks.insert(node.start_byte(), 1usize);
                        }
                    }
                }
                if parent == "decorated_definition"
                    && node.prev_named_sibling().is_some_and(|n| n.kind() == "decorator")
                {
                    max_feeds.insert(node.start_byte(), 1);
                }
                if kind == "block"
                    && let Some(owner) = parent_node
                {
                    let mut before = node.prev_sibling();
                    while let Some(comment) = before.filter(|n| n.kind() == "comment") {
                        before = comment.prev_sibling();
                    }
                    if let Some(colon) = before.filter(|n| n.kind() == ":") {
                        let first_method = owner.kind() == "class_definition"
                            && node
                                .named_child(0)
                                .is_some_and(|n| matches!(n.kind(), "function_definition" | "decorated_definition"));
                        suite_headers.insert(
                            colon.start_byte(),
                            (owner.start_position().column, if first_method { 2 } else { 1 }),
                        );
                    }
                }
                if (kind == "string_start" && parent != "string") || (kind == "string" && node.has_error()) {
                    // Error recovery can expose an unterminated string as code.
                    return None;
                }
                let opaque = match kind {
                    "string" => !node.named_children(&mut node.walk()).any(|n| n.kind() == "interpolation"),
                    "string_content" | "comment" | "line_continuation" => true,
                    // In a debug interpolation, whitespace before '=' is part
                    // of the emitted string, not just Python expression trivia.
                    "interpolation" | "format_expression" => {
                        node.children(&mut node.walk()).any(|n| n.kind() == "=")
                            || node.child_by_field_name("expression").is_some_and(|expr| {
                                // At field depth zero, Python reads `:=` as a format spec starting with `=`,
                                // even when the grammar reports a named expression. Its text is observable.
                                if !source[expr.byte_range()].contains(":=") {
                                    return false;
                                }
                                let mut pending = vec![expr];
                                while let Some(n) = pending.pop() {
                                    if n.kind() == "named_expression" {
                                        return true;
                                    }
                                    if !matches!(n.kind(), "string" | "subscript")
                                        && !n.child(0).is_some_and(|c| matches!(c.kind(), "(" | "[" | "{"))
                                    {
                                        pending.extend(n.named_children(&mut n.walk()));
                                    }
                                }
                                false
                            })
                    }
                    _ => false,
                };
                if !opaque && cursor.goto_first_child() {
                    ancestors.push(node);
                    continue;
                }
                if !node.is_missing() && node.start_byte() < node.end_byte() {
                    if !opaque && node.start_position().row != node.end_position().row {
                        return None;
                    }
                    let mut level = 0;
                    let mut is_continuation = false;
                    let mut continuation = None;
                    let mut alternative_anchor = None;
                    let mut starts_suite = false;
                    let mut header_row = None;
                    let mut group_row = None;
                    let mut in_string = false;
                    // Node::parent searches from the root. Reuse the cursor's
                    // traversal path rather than repeating that search for
                    // every ancestor of every token in a deep expression.
                    for (depth, &n) in ancestors.iter().enumerate().rev() {
                        if n.kind() == "union_pattern"
                            && n.start_position().row != n.end_position().row
                            && ancestors.get(depth + 1).copied().unwrap_or(node).start_byte() == node.start_byte()
                        {
                            alternative_anchor.get_or_insert(n.start_byte());
                        }
                        if n.kind() == "string" {
                            in_string = true;
                        }
                        if level == 0
                            && header_row.is_none()
                            && matches!(
                                n.kind(),
                                "if_statement" | "elif_clause" | "for_statement" | "while_statement" | "with_statement"
                            )
                        {
                            header_row = Some(n.start_position().row);
                        }
                        if n.kind() == "block" {
                            level += 1;
                            starts_suite |= n.start_byte() == node.start_byte()
                                && depth.checked_sub(1).is_some_and(|depth| {
                                    let p = ancestors[depth];
                                    matches!(
                                        p.kind(),
                                        "elif_clause" | "else_clause" | "except_clause" | "finally_clause"
                                    ) || matches!(
                                        p.kind(),
                                        "if_statement" | "for_statement" | "while_statement" | "try_statement"
                                    ) && p.named_children(&mut p.walk()).any(|child| {
                                        matches!(
                                            child.kind(),
                                            "elif_clause" | "else_clause" | "except_clause" | "finally_clause"
                                        )
                                    })
                                });
                        } else if n.start_position().row < node.start_position().row
                            && (pattern_group(n.kind())
                                || matches!(
                                    n.kind(),
                                    "argument_list"
                                        | "parameters"
                                        | "parenthesized_expression"
                                        | "list"
                                        | "set"
                                        | "tuple"
                                        | "dictionary"
                                        | "subscript"
                                        | "interpolation"
                                        | "format_expression"
                                        | "type_parameter"
                                        | "list_comprehension"
                                        | "set_comprehension"
                                        | "dictionary_comprehension"
                                        | "generator_expression"
                                        | "import_from_statement"
                                )
                                || n.kind() == "with_clause" && n.child(0).is_some_and(|open| open.kind() == "("))
                        {
                            if n.kind() == "type_parameter" {
                                // The grammar also uses this node for generic type *arguments*.
                                let declaration = match &ancestors[..depth] {
                                    [.., p] if matches!(p.kind(), "function_definition" | "class_definition") => true,
                                    [.., alias, lhs, generic] => {
                                        alias.kind() == "type_alias_statement"
                                            && generic.kind() == "generic_type"
                                            && alias.child_by_field_name("left") == Some(*lhs)
                                    }
                                    _ => false,
                                };
                                let item = ancestors.get(depth + 1).copied().unwrap_or(node);
                                if !declaration || item.start_byte() != node.start_byte() {
                                    continue;
                                }
                            }
                            is_continuation = true;
                            if continuation.is_none()
                                && let Some((opening, hanging)) =
                                    *delimiters.entry((n.start_byte(), n.end_byte())).or_insert_with(|| {
                                        let has_prefix =
                                            matches!(n.kind(), "import_from_statement" | "subscript" | "class_pattern");
                                        let open = if has_prefix {
                                            n.children(&mut n.walk()).find(|child| matches!(child.kind(), "(" | "["))?
                                        } else {
                                            n.child(0).filter(|child| matches!(child.kind(), "(" | "[" | "{"))?
                                        };
                                        let item_or_close = |kind, named, empty| {
                                            kind != "comment" && (named || empty && matches!(kind, ")" | "]" | "}"))
                                        };
                                        let first = n.children(&mut n.walk()).find(|child| {
                                            child.start_byte() >= open.end_byte()
                                                && item_or_close(
                                                    child.kind(),
                                                    child.is_named(),
                                                    n.named_child_count() == 0,
                                                )
                                        })?;
                                        let mut hanging = first.start_position().row != open.start_position().row;
                                        let mut item = first;
                                        while !hanging {
                                            let current = match item.kind() {
                                                "call" => item.child_by_field_name("arguments"),
                                                "keyword_argument"
                                                | "pair"
                                                | "default_parameter"
                                                | "typed_default_parameter" => item.child_by_field_name("value"),
                                                _ if wrappable(item.kind()) => {
                                                    item.children(&mut item.walk()).find(|child| {
                                                        item_or_close(
                                                            child.kind(),
                                                            child.is_named(),
                                                            item.named_child_count() == 0,
                                                        )
                                                    })
                                                }
                                                _ => None,
                                            };
                                            let Some(next) = current else { break };
                                            // Only a break after a delimiter denotes a hanging list;
                                            // the receiver of a call may itself span several lines.
                                            hanging = wrappable(item.kind())
                                                && next.start_position().row > item.start_position().row;
                                            item = next;
                                        }
                                        Some((open.start_byte(), hanging))
                                    })
                            {
                                // Grouped primary expressions use one indent outside compound headers.
                                let grouped_primary = n.kind() == "parenthesized_expression"
                                    && matches!(
                                        ancestors.get(depth + 1).copied().unwrap_or(node).kind(),
                                        "string" | "concatenated_string" | "attribute" | "call"
                                    )
                                    && !ancestors[..depth].iter().rev().take_while(|p| p.kind() != "block").any(|p| {
                                        matches!(
                                            p.kind(),
                                            "for_statement"
                                                | "class_definition"
                                                | "function_definition"
                                                | "except_clause"
                                        )
                                    });
                                group_row =
                                    (!matches!(n.kind(), "with_clause" | "subscript")).then(|| n.start_position().row);
                                let if_condition = n.kind() == "parenthesized_expression"
                                    && depth.checked_sub(1).is_some_and(|i| ancestors[i].kind() == "if_statement")
                                    && ancestors.get(depth + 1).is_some_and(|child| {
                                        matches!(
                                            child.kind(),
                                            "boolean_operator" | "binary_operator" | "comparison_operator"
                                        )
                                    });
                                continuation = Some(Continuation {
                                    opening,
                                    hanging: hanging || if_condition,
                                    pattern: pattern_group(n.kind()),
                                    closing: matches!(kind, ")" | "]" | "}") && node.end_byte() == n.end_byte(),
                                    extra: if n.kind() == "type_parameter" {
                                        0
                                    } else if matches!(n.kind(), "parameters" | "parenthesized_expression")
                                        && !grouped_primary
                                    {
                                        2
                                    } else {
                                        1
                                    },
                                });
                            }
                        }
                    }
                    if header_row.is_some()
                        && header_row == group_row
                        && let Some(c) = &mut continuation
                    {
                        c.extra = 2;
                    }
                    let generator_argument = parent == "generator_expression"
                        && kind == "("
                        && ancestors.iter().rev().nth(1).is_some_and(|p| p.kind() == "call");
                    let wrap_owner = if generator_argument
                        || wrappable(parent) && matches!(kind, "(" | "[" | "{" | ",")
                        || subscript_open
                        || parent == "import_from_statement" && matches!(kind, "import" | "(" | ",")
                    {
                        parent_node
                    } else if matches!(parent, "for_in_clause" | "if_clause") && matches!(kind, "for" | "in" | "if") {
                        ancestors.iter().rev().nth(1).copied().filter(|owner| comprehension(owner.kind()))
                    } else {
                        None
                    };
                    let wrap = if in_string {
                        None
                    } else {
                        wrap_owner.and_then(|owner| {
                            let open = if subscript_open {
                                node
                            } else if owner.kind() == "import_from_statement" {
                                owner
                                    .children(&mut owner.walk())
                                    .find(|n| n.kind() == "(")
                                    .or_else(|| owner.children(&mut owner.walk()).find(|n| n.kind() == "import"))?
                            } else {
                                owner.child(0).filter(|n| matches!(n.kind(), "(" | "[" | "{"))?
                            };
                            if kind == "import" && open.kind() == "(" {
                                return None;
                            }
                            Some(WrapGroup {
                                wrap_first: subscript_open,
                                opening: open.start_byte(),
                                end: owner.end_byte(),
                                extra: if parent == "parameters"
                                    || !subscript_open && header_row == Some(owner.start_position().row)
                                {
                                    2
                                } else {
                                    1
                                },
                                before_clause: if generator_argument {
                                    Some(open.start_byte())
                                } else if kind == "(" && parent == "argument_list" {
                                    match ancestors.as_slice() {
                                        [.., group, clause, call, _]
                                            if call.kind() == "call"
                                                && matches!(clause.kind(), "for_in_clause" | "if_clause")
                                                && comprehension(group.kind()) =>
                                        {
                                            Some(group.start_byte())
                                        }
                                        _ => None,
                                    }
                                } else {
                                    None
                                },
                                escaped: open.kind() == "import",
                                multiline: owner.start_position().row != owner.end_position().row,
                            })
                        })
                    };
                    // The debug prefix is literal output. Only its format specifier
                    // contains independent replacement fields with editable expressions.
                    let spec = if opaque
                        && matches!(kind, "interpolation" | "format_expression")
                        && node.children(&mut node.walk()).any(|n| n.kind() == "=")
                    {
                        node.child_by_field_name("format_specifier").filter(|spec| {
                            spec.named_child_count() > 0 && spec.start_position().row == node.end_position().row
                        })
                    } else {
                        None
                    };
                    // A comments-only tuple has no first item to align to.
                    if kind == "comment"
                        && parent == "tuple"
                        && continuation.is_none()
                        && let Some(open) = parent_node.and_then(|n| n.child(0)).filter(|n| n.kind() == "(")
                    {
                        continuation = Some(Continuation {
                            opening: open.start_byte(),
                            hanging: true,
                            pattern: false,
                            closing: false,
                            extra: 1,
                        });
                    }
                    let inside_delimiters = preserve_layout
                        && !in_string
                        && !root.has_error()
                        && continuation.as_ref().is_some_and(|c| c.opening < node.start_byte());
                    let bytes = node.start_byte()..spec.map_or(node.end_byte(), |n| n.start_byte());
                    tokens.push(Token {
                        text: &source[bytes.clone()],
                        bytes,
                        kind,
                        parent,
                        level: (!is_continuation && !matches!(kind, "string_content" | "string_end")).then_some(level),
                        starts_suite,
                        inside_delimiters,
                        continuation,
                        alternative_anchor,
                        wrap,
                    });
                    if let Some(spec) = spec {
                        cursor.goto_first_child_for_byte(spec.start_byte())?;
                        ancestors.push(node);
                        continue;
                    }
                }
                while !cursor.goto_next_sibling() {
                    if !cursor.goto_parent() {
                        return Some((
                            tokens,
                            breaks,
                            origins,
                            value_keys,
                            max_feeds,
                            suite_headers,
                            root.to_sexp().replace(" (line_continuation)", ""),
                        ));
                    }
                    ancestors.pop();
                }
            }
        })
        .ok()
        .flatten();
    let Some((tokens, breaks, origins, value_keys, max_feeds, suite_headers, original_tree)) = parsed else {
        return (preserve_layout && !cancelled()).then(Vec::new);
    };
    let can_edit = |start, end| {
        selection
            .as_ref()
            .is_none_or(|range| range.start <= document.byte_to_pos(start) && document.byte_to_pos(end) <= range.end)
    };
    let mut edits = Vec::new();
    let mut layout = Vec::new();
    let mut lines = Lines::default();
    let mut alternatives = BTreeMap::new();
    let origin_starts: BTreeSet<_> = origins.values().chain(value_keys.values()).copied().collect();
    // Final explicit line joins have no following token to indent.
    let last = tokens.iter().rposition(|token| token.kind != "line_continuation");
    let tokens = &tokens[..last.map_or(0, |i| i + 1)];
    let mut suite_comment = None;
    for (index, previous) in tokens.iter().enumerate() {
        if cancelled() {
            return None;
        }
        if previous.alternative_anchor == Some(previous.bytes.start) {
            alternatives.insert(previous.bytes.start, lines.column(source, previous.bytes.start, indent));
        }
        if origin_starts.contains(&previous.bytes.start) {
            let column = lines.column(source, previous.bytes.start, indent);
            lines.anchors.insert(previous.bytes.start, (lines.indent, column));
        }
        let explicit = previous.kind == "line_continuation" && previous.text.ends_with('\n');
        if !explicit && let Some(newline) = previous.text.rfind('\n') {
            // An opaque multiline literal contributes only its last line to the
            // following token gap, without making its own lines reflowable.
            lines.new_line(previous.bytes.start + newline + 1, 0);
        }
        let visible_end = previous.bytes.end - usize::from(explicit);
        let visible = source[previous.bytes.start..visible_end].rsplit('\n').next().unwrap_or_default();
        let token_delta = visible.encode_utf16().count() as isize - classic_columns(visible, indent) as isize;
        let mut column = lines.column(source, visible_end, indent);
        while let Some((point, width)) =
            lines.wrap(column.saturating_add_signed(token_delta), previous.bytes.end, margin as usize, indent, &origins)
        {
            let new_line = if point.group.escaped { " \\\n" } else { "\n" };
            layout.push(TextEdit {
                range: Range::new(document.byte_to_pos(point.bytes.start), document.byte_to_pos(point.bytes.end)),
                new_text: format!("{new_line}{}", " ".repeat(width)),
            });
            column = lines.column(source, visible_end, indent);
        }
        if matches!(previous.kind, "(" | "[" | "{")
            || previous.wrap.is_some_and(|group| group.opening == previous.bytes.start)
        {
            // A sequence used as the first item of a pattern is itself aligned
            // to the outer opener. Its hanging items indent from that column.
            let base = if pattern_group(previous.parent)
                && index
                    .checked_sub(1)
                    .map(|i| &tokens[i])
                    .is_some_and(|outer| pattern_group(outer.parent) && matches!(outer.kind, "(" | "[" | "{"))
            {
                column.saturating_sub(1)
            } else {
                origins
                    .get(&previous.bytes.start)
                    .and_then(|start| lines.anchors.get(start))
                    .map_or(lines.indent, |&(base, _)| base)
            };
            lines.anchors.insert(previous.bytes.start, (base, column));
        }
        let Some(next) = tokens.get(index + 1) else { break };
        let gap = previous.bytes.end..next.bytes.start;
        let original = &source[gap.clone()];
        if previous.kind != "comment" {
            suite_comment = suite_headers.get(&previous.bytes.start).map(|&(column, _)| column).zip(previous.level);
        }
        let next_line = original.rfind('\n').map(|newline| previous.bytes.end + newline + 1);
        if let Some(line_start) = next_line.or_else(|| explicit.then_some(previous.bytes.end)) {
            if !preserve_layout
                && can_edit(gap.start, gap.start)
                && let Some(&minimum) = breaks.get(&next.bytes.start)
            {
                let missing = minimum.saturating_sub(original.bytes().filter(|&b| b == b'\n').count());
                if missing > 0 {
                    let at = document.byte_to_pos(previous.bytes.end);
                    layout.push(TextEdit { range: Range::new(at, at), new_text: "\n".repeat(missing) });
                }
            }
            if !preserve_layout
                && next.continuation.as_ref().is_some_and(|c| c.pattern)
                && let Some((before, _)) = original.split_once('\n')
            {
                let padding = before.strip_suffix('\r').unwrap_or(before);
                if !padding.is_empty() && padding.bytes().all(|b| matches!(b, b' ' | b'\t')) {
                    layout.push(TextEdit {
                        range: Range::new(
                            document.byte_to_pos(gap.start),
                            document.byte_to_pos(gap.start + padding.len()),
                        ),
                        new_text: String::new(),
                    });
                }
            }
            let old_indent = &source[line_start..next.bytes.start];
            // A comment before the first statement (or in an empty suite) is
            // not necessarily a child of the grammar's block node.
            let mut level = next.level;
            if next.kind == "comment"
                && let Some((header_column, header_level)) = suite_comment
            {
                if old_indent.len() > header_column {
                    level = Some(header_level + 1);
                } else {
                    suite_comment = None;
                }
            }
            let import_delimiter = (previous.kind == "(" && previous.parent == "import_from_statement")
                || (next.kind == ")" && next.parent == "import_from_statement");
            let maximum = import_delimiter
                .then_some(1)
                .or_else(|| suite_headers.get(&previous.bytes.start).map(|&(_, maximum)| maximum))
                .or_else(|| max_feeds.get(&next.bytes.start).copied())
                .or_else(|| {
                    (previous.kind == "comment" || next.kind == "comment")
                        .then(|| level.map(|n| if n == 0 { 3 } else { 2 }))
                        .flatten()
                });
            if !preserve_layout && let Some(maximum) = maximum {
                let maximum = maximum.max(breaks.get(&next.bytes.start).copied().unwrap_or(1));
                // Leave the final line break and indentation in their original positions.
                if let Some((cut, _)) = original.match_indices('\n').rev().nth(maximum - 1)
                    && cut > 0
                    && original[..cut].bytes().all(|b| matches!(b, b' ' | b'\t' | b'\n'))
                    && original[..cut].contains('\n')
                {
                    layout.push(TextEdit {
                        range: Range::new(document.byte_to_pos(gap.start), document.byte_to_pos(gap.start + cut)),
                        new_text: String::new(),
                    });
                }
            }
            let explicit_base = explicit.then(|| lines.explicit_base.unwrap_or(lines.indent));
            let width = next
                .alternative_anchor
                .and_then(|at| alternatives.get(&at).copied())
                .or_else(|| explicit_base.map(|base| base + indent))
                .or_else(|| {
                    value_keys
                        .get(&next.bytes.start)
                        .and_then(|key| lines.anchors.get(key))
                        .map(|&(base, _)| base + indent)
                })
                .or_else(|| {
                    origins
                        .get(&next.bytes.start)
                        .filter(|_| matches!(next.kind, "string" | "string_start"))
                        .and_then(|start| lines.anchors.get(start).map(|&(_, aligned)| aligned))
                        .or_else(|| next.continuation.as_ref().and_then(|c| lines.continuation_width(c, indent)))
                        .or_else(|| level.map(|level| level * indent))
                });
            lines.new_line(line_start, 0);
            lines.explicit_base = explicit_base;
            let old_width = classic_columns(old_indent, indent);
            let width = width
                .filter(|_| (!preserve_layout || next.inside_delimiters) && can_edit(line_start, next.bytes.start));
            lines.indent = width.unwrap_or(old_width);
            if let Some(c) = &next.continuation
                && c.hanging
                && let Some(&(base, _)) = lines.anchors.get(&c.opening)
            {
                lines.hanging.entry(c.opening).or_insert(base);
            }
            if let Some(width) = width
                && old_indent.bytes().all(|b| matches!(b, b' ' | b'\t'))
                && (old_indent.len() != width || old_indent.contains('\t'))
            {
                lines.growth = width as isize - old_width as isize;
                layout.push(TextEdit {
                    range: Range::new(document.byte_to_pos(line_start), document.byte_to_pos(next.bytes.start)),
                    new_text: " ".repeat(width),
                });
            }
        } else if !preserve_layout
            && ((previous.kind == ":" && next.starts_suite && can_edit(gap.start, gap.end))
                || (previous.kind == ";"
                    && next.kind != "line_continuation"
                    && breaks.contains_key(&next.bytes.start)
                    && can_edit(previous.bytes.start, next.bytes.end)))
            && let Some(level) = next.level
        {
            let width = level * indent;
            let feeds = breaks.get(&next.bytes.start).copied().unwrap_or(1);
            layout.push(TextEdit {
                range: Range::new(document.byte_to_pos(gap.start), document.byte_to_pos(gap.end)),
                new_text: format!("{}{}", "\n".repeat(feeds), " ".repeat(width)),
            });
            lines.new_line(next.bytes.start, width);
        } else if can_edit(gap.start, gap.end) && original.bytes().all(|b| matches!(b, b' ' | b'\t')) {
            let wanted = spacing(previous, next, equals_spacing).unwrap_or(original);
            if wanted != original {
                lines.growth += wanted.len() as isize - classic_columns(original, indent) as isize;
                edits.push(TextEdit {
                    range: Range::new(document.byte_to_pos(gap.start), document.byte_to_pos(gap.end)),
                    new_text: wanted.into(),
                });
            }
            if !preserve_layout
                && selection.as_ref().is_none_or(|range| range.start != range.end)
                && let Some(group) = previous.wrap
                && !matches!(next.kind, ")" | "]" | "}" | "comment" | "line_continuation")
            {
                lines.candidates.push(WrapPoint {
                    bytes: gap,
                    group,
                    before: column,
                    after: column + classic_columns(wanted, indent),
                    first: previous.bytes.start == group.opening,
                    multiline_first_item: next
                        .wrap
                        .is_some_and(|child| child.multiline && child.opening == next.bytes.start),
                });
            }
        }
    }
    for token in tokens.iter().filter(|token| token.kind == "comment") {
        let body = &token.text[1..];
        if body.is_empty() || body.starts_with(['#', '!', ':']) || !can_edit(token.bytes.start, token.bytes.end) {
            continue;
        }
        let prefix = &body[..body.len() - body.trim_start_matches([' ', '\t']).len()];
        let before = source[..token.bytes.start].rsplit('\n').next().unwrap_or_default();
        let trailing = !before.trim().is_empty();
        if prefix != " " && (trailing || !body.starts_with(char::is_whitespace)) && !body.trim().is_empty() {
            let start = token.bytes.start + 1;
            edits.push(TextEdit {
                range: Range::new(document.byte_to_pos(start), document.byte_to_pos(start + prefix.len())),
                new_text: " ".into(),
            });
        }
    }
    if let Some(range) = &selection {
        let inside = |e: &TextEdit| range.start <= e.range.start && e.range.end <= range.end;
        edits.retain(inside);
        layout.retain(inside);
    }
    let validate = |edits: &mut Vec<TextEdit>| -> Option<bool> {
        if cancelled() {
            return None;
        }
        if edits.is_empty() {
            return Some(true);
        }
        edits.sort_unstable_by_key(|edit| edit.range.start);
        // Even a whitespace-only edit can merge two tokens. Never change the
        // parse of a snippet, including a tree with recoverable syntax errors.
        let mut formatted = document.clone();
        formatted.apply_edits(edits).ok()?;
        syntax
            .with_parsed(language, &formatted.text(), &cancelled, |parsed| {
                parsed.tree.root_node().to_sexp().replace(" (line_continuation)", "") == original_tree
            })
            .ok()
    };
    if layout.is_empty() {
        return validate(&mut edits)?.then_some(edits).or_else(|| preserve_layout.then(Vec::new));
    }
    let replaced: BTreeSet<_> = layout.iter().map(|edit| (edit.range.start, edit.range.end)).collect();
    layout.extend(edits.iter().filter(|e| !replaced.contains(&(e.range.start, e.range.end))).cloned());
    if validate(&mut layout)? {
        Some(layout)
    } else if selection.is_some() || preserve_layout {
        // Applying only part of a suite's indentation may change its parse.
        // Keep local token spacing if it is valid without the layout changes.
        validate(&mut edits)?.then_some(edits).or_else(|| preserve_layout.then(Vec::new))
    } else {
        None
    }
}

fn spacing(left: &Token<'_>, right: &Token<'_>, equals_spacing: EqualsSpacing) -> Option<&'static str> {
    let a = left.text;
    let b = right.text;
    if right.kind == "comment" {
        return Some("  ");
    }
    if matches!(left.kind, "string_start" | "string_content")
        || matches!(right.kind, "string_end" | "string_content" | "type_conversion")
        || left.parent == "format_specifier"
        || (left.kind == "}" && left.parent == "format_expression" && right.parent == "interpolation")
    {
        return None;
    }
    if [left, right]
        .into_iter()
        .any(|t| matches!((t.kind, t.parent), (":=", "named_expression") | ("=", "type_alias_statement")))
    {
        return Some(" ");
    }
    // A replacement field adjoining a collection literal must not become an escaped brace.
    let field = |token: &Token<'_>| matches!(token.parent, "interpolation" | "format_expression");
    let collection = |token: &Token<'_>| {
        matches!(token.parent, "dictionary" | "set" | "dictionary_comprehension" | "set_comprehension")
    };
    if (left.kind == "{" && right.kind == "{" && field(left) && collection(right))
        || (left.kind == "}" && right.kind == "}" && collection(left) && field(right))
    {
        return Some(" ");
    }
    if b == "." && right.parent == "attribute" && a.bytes().all(|b| b.is_ascii_digit() || b == b'_') {
        // `1 .real` is valid Python; removing the space turns `1.` into a float.
        return None;
    }
    if matches!(b, "," | ";") || (a == "." && left.parent == "attribute") || (b == "." && right.parent == "attribute") {
        return Some("");
    }
    if a == "," {
        return Some(if b == ")" && left.parent == "tuple" { "" } else { " " });
    }
    if a == ":" || b == ":" {
        let colon = if a == ":" { left } else { right };
        return match colon.parent {
            // A slice removes space before its colons but keeps the user's
            // spacing after a colon, unless another delimiter takes priority.
            "slice" if b == ":" || b == "]" => Some(""),
            "pair"
            | "lambda"
            | "assignment"
            | "typed_parameter"
            | "typed_default_parameter"
            | "dict_pattern"
            | "if_statement"
            | "elif_clause"
            | "else_clause"
            | "for_statement"
            | "while_statement"
            | "with_statement"
            | "try_statement"
            | "except_clause"
            | "finally_clause"
            | "match_statement"
            | "case_clause"
            | "function_definition"
            | "class_definition" => Some(if a == ":" { " " } else { "" }),
            _ => None,
        };
    }
    if matches!(b, ")" | "]" | "}") || matches!(a, "(" | "[" | "{") {
        return Some("");
    }
    if a == "=" || b == "=" {
        let equals = if a == "=" { left } else { right };
        return match equals.parent {
            "keyword_argument" | "keyword_pattern" => Some(if equals_spacing.keyword_argument { " " } else { "" }),
            "default_parameter" => Some(if equals_spacing.named_parameter { " " } else { "" }),
            "assignment" | "ERROR" | "typed_default_parameter" => Some(" "),
            _ => None,
        };
    }
    if [left, right].into_iter().any(|t| t.kind == "|" && t.parent == "union_pattern") {
        return Some(" ");
    }
    if [left, right].into_iter().any(|t| {
        matches!(t.parent, "binary_operator" | "comparison_operator" | "augmented_assignment")
            && matches!(
                t.text,
                "+" | "-"
                    | "*"
                    | "**"
                    | "/"
                    | "//"
                    | "%"
                    | "@"
                    | "&"
                    | "|"
                    | "^"
                    | "<<"
                    | ">>"
                    | "<"
                    | "<="
                    | ">"
                    | ">="
                    | "=="
                    | "!="
                    | "+="
                    | "-="
                    | "*="
                    | "**="
                    | "/="
                    | "//="
                    | "%="
                    | "@="
                    | "&="
                    | "|="
                    | "^="
                    | "<<="
                    | ">>="
            )
    }) {
        return Some(" ");
    }
    if (b == "(" && matches!(right.parent, "argument_list" | "parameters")) || (b == "[" && right.parent == "subscript")
    {
        return Some("");
    }
    if right.kind == "*" && right.parent == "except_clause" && left.kind == "except" {
        return Some("");
    }
    if left.kind == "*" && left.parent == "except_clause" {
        return Some(" ");
    }
    if matches!(a, "*" | "**")
        && matches!(
            left.parent,
            "list_splat"
                | "dictionary_splat"
                | "list_splat_pattern"
                | "dictionary_splat_pattern"
                | "splat_pattern"
                | "splat_type"
        )
    {
        return Some("");
    }
    if matches!(
        (left.kind, left.parent),
        ("type", "type_alias_statement") | ("nonlocal", "nonlocal_statement") | ("global", "global_statement")
    ) || [left, right].into_iter().any(|t| t.parent == "boolean_operator" && matches!(t.kind, "and" | "or"))
    {
        return Some(" ");
    }
    if [left, right].into_iter().any(|t| {
        matches!(
            t.kind,
            "->" | "for"
                | "in"
                | "if"
                | "else"
                | "elif"
                | "lambda"
                | "from"
                | "import"
                | "as"
                | "async"
                | "def"
                | "await"
                | "return"
                | "raise"
                | "yield"
                | "class"
                | "match"
                | "case"
                | "except"
                | "while"
                | "with"
                | "assert"
        )
    }) {
        return Some(" ");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_format(source: &str, expected: &str) {
        assert_format_at(source, expected, 120);
    }

    fn assert_format_at(source: &str, expected: &str, margin: u32) {
        let syntax = Syntax::new();
        let language = LanguageId::new("python");
        let mut document = Document::new(source);
        let edits = edits(&syntax, &language, &document, source, margin, 4, EqualsSpacing::default(), None, None)
            .expect("must format natively");
        document.apply_edits(&edits).unwrap();
        assert_eq!(document.text(), expected);
    }

    #[test]
    fn preserves_explicit_joins_in_imports_next_to_an_incomplete_statement() {
        let valid = "from example import one, \\\n    two  # keep\n";
        assert_format(valid, valid);
        let mixed = format!("{valid}from example import three, four,\n");
        assert_format(&mixed, &mixed);
    }

    #[test]
    fn preserves_unfinished_line_joins_at_end_of_input() {
        for source in [
            "def foo():\n    pass\n\\\n\\\n\\\n",
            "def foo():\n    pass \\\n\\\n\\\n",
            "def foo():\n    pass \\\n\\\n\\",
        ] {
            assert_format(source, source);
        }
    }

    #[test]
    fn separates_f_string_field_braces_from_collection_braces_only() {
        let source = "a = f'{  {1}  }'\nb = f'{  {1}.intersection({2})  }'\nc = f'{ x if x else {2}  }'\n";
        let expected = "a = f'{ {1} }'\nb = f'{ {1}.intersection({2})}'\nc = f'{x if x else {2} }'\n";
        assert_format(source, expected);
        assert_format(expected, expected);
        assert_format("s = f'{ {1} = }|{value: >{ width } }'\n", "s = f'{ {1} = }|{value: >{width} }'\n");
    }

    #[test]
    fn closes_unpacking_prefixes_without_changing_infix_operators() {
        assert_format("def f(* args, ** kw): bar(* args, ** kw)\n", "def f(*args, **kw): bar(*args, **kw)\n");
        assert_format("a, * b, c = range(5)\n", "a, *b, c = range(5)\n");
        assert_format("type A[T, * Ts, ** P] = tuple[*Ts, T]\n", "type A[T, *Ts, **P] = tuple[*Ts, T]\n");
        assert_format(
            "match x:\n    case [* xs]: pass\n    case {** rest}: pass\n",
            "match x:\n    case [*xs]: pass\n    case {**rest}: pass\n",
        );
        assert_format("product=a*b\npower=a**b\n", "product = a * b\npower = a ** b\n");
    }

    #[test]
    fn spaces_boolean_and_declaration_keywords_in_context() {
        assert_format("type   a = int\n", "type a = int\n");
        assert_format("True   and  False\n", "True and False\n");
        assert_format(
            "def f(y):\n    x = 42\n\n    def g():\n        nonlocal    x,   y\n        x = 'spam'\n        y += 1\n",
            "def f(y):\n    x = 42\n\n    def g():\n        nonlocal x, y\n        x = 'spam'\n        y += 1\n",
        );
        assert_format("type(1)\n", "type(1)\n");
    }

    #[test]
    fn uses_keyword_spacing_in_class_patterns() {
        let source = "match x:\n    case C(foo =  1, bar=2):\n        pass\n";
        for (spaces, expected) in [(false, "C(foo=1, bar=2)"), (true, "C(foo = 1, bar = 2)")] {
            let mut doc = Document::new(source);
            let spacing = EqualsSpacing { keyword_argument: spaces, named_parameter: !spaces };
            let changes =
                edits(&Syntax::new(), &LanguageId::new("python"), &doc, source, 120, 4, spacing, None, None).unwrap();
            doc.apply_edits(&changes).unwrap();
            assert_eq!(doc.text(), format!("match x:\n    case {expected}:\n        pass\n"));
        }
    }

    #[test]
    fn skips_native_formatting_after_the_deadline() {
        let source = "x=1\n";
        assert!(
            edits(
                &Syntax::new(),
                &LanguageId::new("python"),
                &Document::new(source),
                source,
                120,
                4,
                EqualsSpacing::default(),
                None,
                Some(Instant::now()),
            )
            .is_none()
        );
    }

    #[test]
    fn spaces_comprehension_clauses_and_lambda_bodies() {
        assert_format(
            "odds=[x  for x in range(10)  if x%2==1]\nresult = sorted(items,key=lambda row:(row[0], row[1]))\n",
            "odds = [x for x in range(10) if x % 2 == 1]\nresult = sorted(items, key=lambda row: (row[0], row[1]))\n",
        );
    }

    #[test]
    fn spaces_variable_annotations_with_and_without_a_value() {
        assert_format("class C:\n  attr  :int\n  other:int=1\n", "class C:\n    attr: int\n    other: int = 1\n");
    }

    #[test]
    fn spaces_alternatives_in_patterns_without_touching_literal_bars() {
        assert_format(
            "match item:\n    case [1|2|3, 'a|b'] if a|b:\n        pass\n",
            "match item:\n    case [1 | 2 | 3, 'a|b'] if a | b:\n        pass\n",
        );
    }

    #[test]
    fn spaces_nested_format_expressions_but_keeps_debug_text_verbatim() {
        assert_format(
            "s = f'{value+1  =  !r: >{width+2}.{precision-1}f} {x=:{w+1 = }}'\n",
            "s = f'{value+1  =  !r: >{width + 2}.{precision - 1}f} {x=:{w+1 = }}'\n",
        );
    }

    #[test]
    fn separates_semicolon_statements_but_not_inline_suites_or_comments() {
        assert_format(
            "assert n>0,'empty'; del data[key]\nif ready:\n  send(\n      event); other(); # done\nif ready: first();second()\n",
            "assert n > 0, 'empty';\ndel data[key]\nif ready:\n    send(\n        event);\n    other();  # done\nif ready: first();second()\n",
        );
        assert_format("import os; import sys; print(sys)\n", "import os;\nimport sys;\n\nprint(sys)\n");
    }

    #[test]
    fn splits_only_selected_semicolon_boundaries() {
        let source = "s='🧪';left();middle();right()\n";
        let document = Document::new(source);
        let middle = source.find("middle").unwrap();
        for (start, end, expected) in [
            (middle - 1, middle + "middle".len(), "s='🧪';left();\nmiddle();right()\n"),
            (middle, middle, source),
            (middle, middle + "middle()".len(), source),
        ] {
            let start = document.byte_to_pos(start);
            let end = document.byte_to_pos(end);
            let changes = edits(
                &Syntax::new(),
                &LanguageId::new("python"),
                &document,
                source,
                120,
                4,
                EqualsSpacing::default(),
                Some(Range::new(start, end)),
                None,
            )
            .unwrap();
            assert!(changes.iter().all(|edit| start <= edit.range.start && edit.range.end <= end));
            let mut result = document.clone();
            result.apply_edits(&changes).unwrap();
            assert_eq!(result.text(), expected);
        }
    }

    #[test]
    fn spaces_imports_without_reordering_them() {
        assert_format(
            "from pkg import (one,two,three,)\nfrom pkg.other  import name\n",
            "from pkg import (one, two, three, )\nfrom pkg.other import name\n",
        );
    }

    #[test]
    fn spaces_exception_group_marker_in_its_clause() {
        assert_format(
            "try:\n f()\nexcept* ValueError as err:\n handle(err)\n",
            "try:\n    f()\nexcept* ValueError as err:\n    handle(err)\n",
        );
        assert_format(
            "try:\n    calc(a*b)\nexcept *  (TypeError,ValueError):\n    report(*errors)\n",
            "try:\n    calc(a * b)\nexcept* (TypeError, ValueError):\n    report(*errors)\n",
        );
    }

    #[test]
    fn spaces_type_alias_assignment_independently_of_default_arguments() {
        assert_format("type Pair[T]=tuple[T,T]\n", "type Pair[T] = tuple[T, T]\n");
        assert_format(
            "type Scalar=int\ndef f(x=1): return g(x=x)\n",
            "type Scalar = int\n\n\ndef f(x=1): return g(x=x)\n",
        );
    }

    #[test]
    fn spaces_assignment_expressions_without_changing_debug_text() {
        assert_format("if (n:=len(xs))>0:\n use(n)\n", "if (n := len(xs)) > 0:\n    use(n)\n");
        assert_format(
            "items=[x:=1+v for v in rows]\ns=f'{(x:=3)=} {(x:=4)} {x:=10} {x:{w:=2}} {x,x:=1,2} {g(x:=5)}'\n",
            "items = [x := 1 + v for v in rows]\ns = f'{(x:=3)=} {(x := 4)} {x:=10} {x:{w:=2}} {x,x:=1,2} {g(x := 5)}'\n",
        );
    }

    #[test]
    fn indents_grouped_strings_without_reindenting_their_contents() {
        assert_format(
            "text = (\n    \"\"\"first\n  second\n third\"\"\"\n)\n",
            "text = (\n    \"\"\"first\n  second\n third\"\"\"\n)\n",
        );
        assert_format(
            "def text():\n  return (\n           r\"\"\"first\n  second\n third\"\"\"\n  )\n",
            "def text():\n    return (\n        r\"\"\"first\n  second\n third\"\"\"\n    )\n",
        );
        assert_format(
            "if (\n \"\"\"first\n second\"\"\"\n):\n pass\n",
            "if (\n        \"\"\"first\n second\"\"\"\n):\n    pass\n",
        );
        assert_format("s = (\n 'foo'\n 'bar'\n)\n", "s = (\n    'foo'\n    'bar'\n)\n");
    }

    #[test]
    fn formats_only_selected_gaps_around_grouped_strings_and_assignments() {
        let source = "type Pair=int\ntext=(\n \"\"\"first\n  second\"\"\"\n)\nif (n:=1): pass\n";
        let mut document = Document::new(source);
        let start = document.byte_to_pos(source.find("text").unwrap());
        let end = document.byte_to_pos(source.find("second").unwrap());
        let changes = edits(
            &Syntax::new(),
            &LanguageId::new("python"),
            &document,
            source,
            120,
            4,
            EqualsSpacing::default(),
            Some(Range::new(start, end)),
            None,
        )
        .unwrap();
        assert!(changes.iter().all(|edit| start <= edit.range.start && edit.range.end <= end));
        document.apply_edits(&changes).unwrap();
        assert_eq!(document.text(), "type Pair=int\ntext = (\n    \"\"\"first\n  second\"\"\"\n)\nif (n:=1): pass\n");
    }

    #[test]
    fn preserves_literal_lines() {
        assert_format(
            "path=r'\\path\\name'\nblob = '''first\n  second\n'''\n",
            "path = r'\\path\\name'\nblob = '''first\n  second\n'''\n",
        );
    }

    #[test]
    fn formats_only_expressions_in_interpolated_strings() {
        assert_format(
            "message=f'answer: {1+2}, {result  !r}'\na=f'{ 1+2 } {x+y=} {x+y!r:>{width+1}}'\nb=f'{(x+y)=}' f'{x+y}'\n",
            "message = f'answer: {1 + 2}, {result  !r}'\na = f'{1 + 2} {x+y=} {x + y!r:>{width + 1}}'\nb = f'{(x+y)=}' f'{x + y}'\n",
        );
    }

    #[test]
    fn spaces_comments_but_preserves_shebangs_and_double_hashes() {
        assert_format(
            "#!/usr/bin/env python\nx=1#note\ny = 2 # note\n#another\na=1#type: ignore\nb=2#noqa\nc=3##title\n##heading\n#---\n#\n",
            "#!/usr/bin/env python\nx = 1  # note\ny = 2  # note\n# another\na = 1  # type: ignore\nb = 2  # noqa\nc = 3  ##title\n##heading\n# ---\n#\n",
        );
    }

    #[test]
    fn normalizes_tabs_inside_a_dictionary_without_reindenting_its_suite() {
        assert_format(
            "if ok:\n\tdata = {\n\t\t'a': one,\n'b': two,\n\t}\n\tuse(data)\n",
            "if ok:\n\tdata = {\n        'a': one,\n        'b': two,\n    }\n\tuse(data)\n",
        );
    }

    #[test]
    fn indents_a_dictionary_value_from_its_key_line() {
        assert_format(
            "data = {\n 'a':\n left or right,\n 'b': [\n item,\n ],\n}\n",
            "data = {\n    'a':\n        left or right,\n    'b': [\n        item,\n    ],\n}\n",
        );
    }

    #[test]
    fn edits_only_selected_dictionary_indentation() {
        let source = "items = {\n\t  '🐍':\nleft or right,\n\t'b': two,\n}\n";
        let value = source.find("left").unwrap();
        let tab = source.find("\t'b'").unwrap();
        for (start, end, expected) in [
            (value, value, source.to_owned()),
            (value, value + 1, source.replace("\nleft", "\n          left")),
            (tab, tab + 1, source.replace("\t'b'", "    'b'")),
        ] {
            let mut document = Document::new(source);
            let (start, end) = (document.byte_to_pos(start), document.byte_to_pos(end));
            let changes = edits(
                &Syntax::new(),
                &LanguageId::new("python"),
                &document,
                source,
                120,
                4,
                EqualsSpacing::default(),
                Some(Range::new(start, end)),
                None,
            )
            .unwrap();
            assert!(changes.iter().all(|edit| start <= edit.range.start && edit.range.end <= end));
            document.apply_edits(&changes).unwrap();
            assert_eq!(document.text(), expected);
        }
    }

    #[test]
    fn preserves_suite_membership_with_mixed_indentation() {
        assert_format(
            "if a:\n        \tif b:\n        \t x=1\n \t      \ty=2\n",
            "if a:\n        \tif b:\n        \t x = 1\n \t      \ty = 2\n",
        );
    }

    #[test]
    fn indents_suites_and_spaces_type_annotations() {
        assert_format(
            "def compute(a:int=1,b=2) ->int:\n  return a+b\n",
            "def compute(a: int = 1, b=2) -> int:\n    return a + b\n",
        );
        assert_format(
            "match value:\n  case {\"kind\":kind,\"x\":x}:\n   print( kind,x )\n",
            "match value:\n    case {\"kind\": kind, \"x\": x}:\n        print(kind, x)\n",
        );
    }

    #[test]
    fn expands_inline_conditional_suites() {
        assert_format("if ready: run(); check()\nelse: stop()\n", "if ready:\n    run(); check()\nelse:\n    stop()\n");
    }

    #[test]
    fn separates_top_level_definitions_and_imports() {
        assert_format(
            "import a\nx=1\ndef first():\n  pass\nx=2\n@wrap\ndef second():\n  pass\n",
            "import a\n\nx = 1\n\n\ndef first():\n    pass\n\n\nx = 2\n\n\n@wrap\ndef second():\n    pass\n",
        );
    }

    #[test]
    fn separates_nested_definitions_without_adding_blank_lines_after_the_header() {
        assert_format(
            "def outer():\n  def nested():\n    pass\n  def other():\n    pass\n  return nested\n",
            "def outer():\n    def nested():\n        pass\n\n    def other():\n        pass\n\n    return nested\n",
        );
    }

    #[test]
    fn aligns_selected_continuation_to_the_unchanged_opening_line() {
        let source = "x=        f(a,\n b)\n";
        let mut document = Document::new(source);
        let start = document.byte_to_pos(source.find('\n').unwrap() + 1);
        let end = document.byte_to_pos(source.len());
        let changes = edits(
            &Syntax::new(),
            &LanguageId::new("python"),
            &document,
            source,
            120,
            4,
            EqualsSpacing::default(),
            Some(Range::new(start, end)),
            None,
        )
        .unwrap();
        document.apply_edits(&changes).unwrap();
        assert_eq!(document.text(), "x=        f(a,\n            b)\n");
    }

    #[test]
    fn indents_hanging_continuations_and_aligns_existing_arguments() {
        assert_format(
            "res = call(\n   a,\n   b,\n    )\na=f(x,\n  y,\n  z)\nb=[1,\n  2,\n    ]\n",
            "res = call(\n    a,\n    b,\n)\na = f(x,\n      y,\n      z)\nb = [1,\n     2,\n     ]\n",
        );
    }

    #[test]
    fn wraps_call_arguments_at_the_margin_and_aligns_the_continuation() {
        assert_format(
            "answer = calculate(first_parameter_name=12345678, second_parameter_name=12345678, third_parameter_name=12345678, fourth_parameter_name=12345678)\n",
            "answer = calculate(first_parameter_name=12345678, second_parameter_name=12345678, third_parameter_name=12345678,\n                   fourth_parameter_name=12345678)\n",
        );
    }

    #[test]
    fn wraps_at_the_overflowing_argument_and_counts_the_closer() {
        let a = "a".repeat(30);
        let b = "b".repeat(30);
        let c = "c".repeat(49);
        let fitting = format!("r = fn({a}, {b}, {})\n", &c[..48]);
        assert_format(&fitting, &fitting);
        assert_format(&format!("r=fn({a},{b},{c})\n"), &format!("r = fn({a}, {b},\n       {c})\n"));
        let b = "b".repeat(83);
        assert_format(&format!("r = fn({a}, {b}, c)\n"), &format!("r = fn({a},\n       {b}, c)\n"));
    }

    #[test]
    fn wraps_at_a_comprehension_guard() {
        let a = "a".repeat(30);
        let b = "b".repeat(30);
        let c = "c".repeat(30);
        let d = "d".repeat(30);
        assert_format(&format!("r=[{a} for {b} in {c} if {d}]\n"), &format!("r = [{a} for {b} in {c} if\n     {d}]\n"));
    }

    #[test]
    fn keeps_backslashes_and_distinguishes_expression_continuation_indents() {
        assert_format("r = a + \\\n b\nr = (\n a +\n b\n )\n", "r = a + \\\n    b\nr = (\n        a +\n        b\n)\n");
    }

    #[test]
    fn measures_wide_symbols_before_a_token_and_utf16_inside_it() {
        let snakes = "🐍".repeat(107);
        assert_format(&format!("r = f('{snakes}', z)\n"), &format!("r = f(\n    '{snakes}', z)\n"));
        let han = "漢".repeat(55);
        assert_format(&format!("r = f('{han}', z)\n"), &format!("r = f('{han}',\n      z)\n"));
    }

    #[test]
    fn aligns_parenthesized_imports_and_propagates_first_item_hanging_indent() {
        assert_format(
            "from pkg import (aaa,\n bbb,\n  )\nfrom pkg import (\n aaa,\n bbb,\n  )\n",
            "from pkg import (aaa,\n                 bbb,\n                 )\nfrom pkg import (\n    aaa,\n    bbb,\n)\n",
        );
        assert_format(
            "r = outer(key=inner(\n x,\n y\n ),\n z=1,\n )\nif test(\n a,\n b\n ): run()\n",
            "r = outer(key=inner(\n    x,\n    y\n),\n    z=1,\n)\nif test(\n        a,\n        b\n): run()\n",
        );
    }

    #[test]
    fn wraps_the_outer_call_before_an_existing_multiline_first_item() {
        let a = "a".repeat(30);
        let b = "b".repeat(30);
        let c = "c".repeat(30);
        let d = "d".repeat(30);
        assert_format_at(
            &format!("r = outer([{a},\n  {b}\n  ], {c}, {d})\n"),
            &format!("r = outer(\n    [{a},\n     {b}\n     ],\n    {c},\n    {d})\n"),
            24,
        );
    }

    #[test]
    fn matches_successive_passes_when_a_nested_argument_becomes_multiline() {
        let first = "fn(dict(\n    key=aaaaaa),\n   bbbbbb)\n";
        let second = "fn(dict(\n    key=aaaaaa),\n    bbbbbb)\n";
        assert_format_at("fn(dict(key=aaaaaa), bbbbbb)\n", first, 12);
        assert_format_at(first, second, 12);
        assert_format_at(second, second, 12);
    }

    #[test]
    fn wraps_flat_from_imports_with_explicit_line_joins() {
        let a = "a".repeat(30);
        let b = "b".repeat(30);
        let c = "c".repeat(30);
        let expected = format!("from some_module import \\\n    {a}, \\\n    {b}, \\\n    {c}\n");
        assert_format_at(&format!("from some_module import {a}, {b}, {c}\n"), &expected, 24);
        assert_format_at(&expected, &expected, 24);
    }

    #[test]
    fn aligns_class_pattern_at_its_parenthesis() {
        assert_format(
            "match x:\n    case Class(1,\n    foo=2,\n    bar=3):\n        pass\n",
            "match x:\n    case Class(1,\n               foo=2,\n               bar=3):\n        pass\n",
        );
        assert_format(
            "match x:\n    case Class(\n    1,\n    foo=2,\n    bar=3\n    ):\n        pass\n",
            "match x:\n    case Class(\n        1,\n        foo=2,\n        bar=3\n    ):\n        pass\n",
        );
    }

    #[test]
    fn aligns_destructuring_targets_and_sequence_patterns() {
        assert_format("(x,\ny) = values\n[\na,\nb\n] = values\n", "(x,\n y) = values\n[\n    a,\n    b\n] = values\n");
        assert_format(
            "match x:\n    case [1,\n      2]:\n        pass\n",
            "match x:\n    case [1,\n          2]:\n        pass\n",
        );
        assert_format(
            "match x:\n    case {\n    'foo': 1,\n    'bar': 2,\n    'baz': 3\n    }:\n        pass\n",
            "match x:\n    case {\n        'foo': 1,\n        'bar': 2,\n        'baz': 3\n    }:\n        pass\n",
        );
    }

    #[test]
    fn aligns_alternatives_to_the_first_pattern() {
        assert_format(
            "match x:\n    case [1, 2 |\n         3]:\n        pass\n    case Node(k=1 |\n              2):\n        pass\n",
            "match x:\n    case [1, 2 |\n             3]:\n        pass\n    case Node(k=1 |\n                2):\n        pass\n",
        );
        assert_format(
            "match x:\n    case 1 | \\\n      2:\n        pass\n",
            "match x:\n    case 1 | \\\n         2:\n        pass\n",
        );
    }

    #[test]
    fn aligns_a_hanging_first_nested_pattern_to_its_opener() {
        assert_format(
            "match x:\n    case [(\n 1,\n 2\n ),\n 3]:\n        pass\n",
            "match x:\n    case [(\n              1,\n              2\n          ),\n          3]:\n        pass\n",
        );
        assert_format(
            "match x:\n    case Node([\n       1,\n       2\n       ],\n    3):\n        pass\n",
            "match x:\n    case Node([\n                  1,\n                  2\n              ],\n              3):\n        pass\n",
        );
    }

    #[test]
    fn aligns_declaration_type_parameters() {
        assert_format(
            "class Clazz[A, B, C,\nD, E, F]:\n    pass\n",
            "class Clazz[A, B, C,\n            D, E, F]:\n    pass\n",
        );
        assert_format("def foo[A, B, C,\nD, E, F]():\n    pass\n", "def foo[A, B, C,\n        D, E, F]():\n    pass\n");
        assert_format(
            "type myType[A, B, C,\n    D, E, F] = None\n",
            "type myType[A, B, C,\n            D, E, F] = None\n",
        );
        assert_format("def f[\nT,\nU\n]():\n    pass\n", "def f[\nT,\nU\n]():\n    pass\n");
    }

    #[test]
    fn cleans_the_line_break_gap_between_pattern_items() {
        assert_format(
            "match x:\n    case [\n    1, \n    2, \n    3\n    ]:\n        pass\n    case (\n    1, \n    2, \n    3\n    ):\n        pass\n",
            "match x:\n    case [\n        1,\n        2,\n        3\n    ]:\n        pass\n    case (\n        1,\n        2,\n        3\n    ):\n        pass\n",
        );
    }

    #[test]
    fn widens_hanging_arguments_only_on_the_header_line() {
        assert_format(
            "for item in items(\n inner(\n value)):\n pass\n",
            "for item in items(\n        inner(\n            value)):\n    pass\n",
        );
        assert_format(
            "with manager(\n inner(\n value)):\n pass\n",
            "with manager(\n        inner(\n            value)):\n    pass\n",
        );
    }

    #[test]
    fn indents_binary_operands_of_the_if_condition_but_aligns_elif() {
        assert_format(
            "if (ready and\n ok):\n pass\nelif (ready and\n ok):\n pass\n",
            "if (ready and\n        ok):\n    pass\nelif (ready and\n      ok):\n    pass\n",
        );
    }

    #[test]
    fn wraps_the_sole_generator_argument_before_its_clauses() {
        assert_format_at(
            "result = collect(some_expensive_function(item) for item in input_values) + tail\n",
            "result = collect(\n    some_expensive_function(item) for item in input_values) + tail\n",
            70,
        );
    }

    #[test]
    fn aligns_parenthesized_with_items_like_collection_items() {
        assert_format(
            "with (first() as a,\nsecond() as b):\n pass\n",
            "with (first() as a,\n      second() as b):\n    pass\n",
        );
        assert_format("with (\nfirst(),\nsecond()\n):\n pass\n", "with (\n    first(),\n    second()\n):\n    pass\n");
    }

    #[test]
    fn keeps_call_chains_aligned_to_the_first_receiver() {
        assert_format(
            "answer = (thing\n .make()\n .finish())\n",
            "answer = (thing\n          .make()\n          .finish())\n",
        );
        assert_format("result = [value\n .method()\n ]\n", "result = [value\n          .method()\n          ]\n");
    }

    #[test]
    fn uses_a_single_indent_for_a_grouped_call_chain() {
        assert_format(
            "def read():\n return (\n obj.first()\n .second(\n arg\n )\n )\n",
            "def read():\n    return (\n        obj.first()\n        .second(\n            arg\n        )\n    )\n",
        );
    }

    #[test]
    fn anchors_split_literals_and_nested_arguments_to_the_receiver() {
        assert_format(
            "log.write(\"one\"\n \"two\".replace(\n a, b))\n",
            "log.write(\"one\"\n          \"two\".replace(\n    a, b))\n",
        );
    }

    #[test]
    fn breaks_inside_the_iterable_call_before_splitting_its_for_clause() {
        assert_format_at(
            "values = [x for x in many_items_with_a_long_name.filter(check(left_value) | check(right_value))]\n",
            "values = [x for x in many_items_with_a_long_name.filter(\n    check(left_value) | check(right_value))]\n",
            70,
        );
    }

    #[test]
    fn propagates_hanging_indent_from_empty_multiline_values() {
        assert_format("call(key=[\n ],\n other=1)\n", "call(key=[\n],\n    other=1)\n");
        assert_format("def run(key=[\n ],\n other=1):\n pass\n", "def run(key=[\n],\n        other=1):\n    pass\n");
    }

    #[test]
    fn normalizes_trailing_comments_but_preserves_doc_comment_markers() {
        assert_format(
            "## heading\n#: module docs\n#   keep the art\nx = 1  #\t  note\nx = 2  #: field docs\n",
            "## heading\n#: module docs\n#   keep the art\nx = 1  # note\nx = 2  #: field docs\n",
        );
    }

    #[test]
    fn indents_comments_inside_an_otherwise_empty_tuple() {
        assert_format(
            "if active:\n    values = (\n# first\n        # second\n    )\n",
            "if active:\n    values = (\n        # first\n        # second\n    )\n",
        );
    }

    #[test]
    fn separates_module_dunder_assignment_from_imports() {
        assert_format(
            "__all__ = [\"f\"]\nimport sys\nname = 1\nimport time\n",
            "__all__ = [\"f\"]\n\nimport sys\n\nname = 1\nimport time\n",
        );
    }

    #[test]
    fn removes_blank_lines_between_decorators_and_the_definition() {
        assert_format(
            "@outer\n\n@wrap(\n    value,\n)  # note\n\nasync def work(): pass\n",
            "@outer\n@wrap(\n    value,\n)  # note\nasync def work(): pass\n",
        );
    }

    #[test]
    fn indents_comments_between_a_suite_header_and_its_body() {
        assert_format(
            "if outer:\n  if inner: # why\n    # leading\n    # second\n    pass\n  # outside\n  done()\n",
            "if outer:\n    if inner:  # why\n        # leading\n        # second\n        pass\n    # outside\n    done()\n",
        );
    }

    #[test]
    fn preserves_trailing_explicit_joins_without_a_following_statement() {
        assert_format("def f():\n    pass \\\n\\\n\\\n\n", "def f():\n    pass \\\n\\\n\\\n\n");
    }

    #[test]
    fn limits_blank_lines_at_from_import_delimiters() {
        assert_format("from lib import (\n\n    a as b,\n    c,\n\n)\n", "from lib import (\n    a as b,\n    c,\n)\n");
    }

    #[test]
    fn keeps_comment_and_blank_line_edits_inside_selection() {
        let source = "v = '🧪'\n# about f\n@wrap\n\ndef f(): pass  #   note\n";
        let document = Document::new(source);
        let end_of_first = source.find('\n').unwrap();
        let gap = source.find("\n\ndef").unwrap();
        let comment = source.find("#   note").unwrap();
        for (start, end, expected) in [
            (end_of_first, end_of_first, source.to_string()),
            (gap, gap + 2, source.replace("\n\ndef", "\ndef")),
            (comment + 1, comment + 3, source.to_string()),
            (comment, comment + 8, source.replace("#   note", "# note")),
        ] {
            let start = document.byte_to_pos(start);
            let end = document.byte_to_pos(end);
            let changes = edits(
                &Syntax::new(),
                &LanguageId::new("python"),
                &document,
                source,
                120,
                4,
                EqualsSpacing::default(),
                Some(Range::new(start, end)),
                None,
            )
            .unwrap();
            assert!(changes.iter().all(|edit| start <= edit.range.start && edit.range.end <= end));
            let mut result = document.clone();
            result.apply_edits(&changes).unwrap();
            assert_eq!(result.text(), expected);
        }
    }

    #[test]
    fn separates_declarations_before_their_leading_comments() {
        assert_format(
            "class C:\n    pass\n# about f\n# details\n@wrap\ndef f():\n    pass\nx = 3  # trailing\n# about G\nclass G: pass\n",
            "class C:\n    pass\n\n\n# about f\n# details\n@wrap\ndef f():\n    pass\n\n\nx = 3  # trailing\n\n\n# about G\nclass G: pass\n",
        );
    }

    #[test]
    fn limits_blank_lines_between_statements_and_suite_comments() {
        assert_format(
            "if a:\n\n    # leading\n\n\n    # second\n\n\n    x = 1\n\n\n\n    y = 2\n",
            "if a:\n    # leading\n\n    # second\n\n    x = 1\n\n    y = 2\n",
        );
    }

    #[test]
    fn wraps_the_index_when_the_assignment_suffix_exceeds_the_margin() {
        let source = "if ready:\n    records['a  b'] = 'unchanged  value'\n";
        let expected = "if ready:\n    records[\n        'a  b'] = 'unchanged  value'\n";
        let width = source.lines().last().unwrap().len() as u32;
        assert_format_at(source, source, width);
        assert_format_at(source, expected, width - 1);
        assert_format_at(expected, expected, width - 1);
    }

    #[test]
    fn indents_a_wrapped_slice_from_its_call_receiver() {
        let source = "def f(s):\n    return s.convert(r'keep   [x]  \\n  and  spaces')[::-1]\n";
        let expected = "def f(s):\n    return s.convert(\n        r'keep   [x]  \\n  and  spaces')[\n        ::-1]\n";
        assert_format_at(source, expected, 30);
        assert_format_at(expected, expected, 30);
    }

    #[test]
    fn wraps_only_selected_subscript_gaps() {
        let source = "label = '🧪'\nrecords['two  words'] = 'another  value'\n";
        let doc = Document::new(source);
        let gap = source.find('[').unwrap() + 1;
        for (start, end, expected) in [
            (gap, gap, source.to_string()),
            (gap + 1, gap + 4, source.to_string()),
            (gap - 1, gap + 1, source.replace("['two", "[\n    'two")),
        ] {
            let start = doc.byte_to_pos(start);
            let end = doc.byte_to_pos(end);
            let changes = edits(
                &Syntax::new(),
                &LanguageId::new("python"),
                &doc,
                source,
                28,
                4,
                EqualsSpacing::default(),
                Some(Range::new(start, end)),
                None,
            )
            .unwrap();
            assert!(changes.iter().all(|edit| start <= edit.range.start && edit.range.end <= end));
            let mut result = doc.clone();
            result.apply_edits(&changes).unwrap();
            assert_eq!(result.text(), expected);
        }
    }

    #[test]
    fn ignores_brackets_in_literal_text_and_interpolations() {
        let source = concat!(
            "plain = r\"mapping['not  a key'] and  more\"\n",
            "ordinary = f\"{mapping['a  long  literal  key']}\"\n",
            "debug = f\"{mapping[  'literal  spacing'  ]=}\"\n",
        );
        assert_format_at(source, source, 24);
    }

    #[test]
    fn allows_a_break_after_a_short_assignment_receiver() {
        let source = "d['field'] = 'another indivisible literal'\n";
        let expected = "d[\n    'field'] = 'another indivisible literal'\n";
        assert_format_at(source, expected, 30);
        assert_format_at(expected, expected, 30);
    }

    #[test]
    fn keeps_the_receiver_anchor_when_a_late_break_moves_the_bracket() {
        let source = "if ready:\n    make('alpha', 'beta', 'gamma')[::-1] = another_value\n";
        let expected = "if ready:\n    make('alpha', 'beta',\n         'gamma')[\n        ::-1] = another_value\n";
        assert_format_at(source, expected, 36);
        assert_format_at(expected, expected, 36);
    }

    #[test]
    fn uses_normal_indents_for_nested_indices_in_a_condition() {
        let source = "if records[mapping['abc']]:\n    pass\n";
        let expected = "if records[\n    mapping[\n        'abc']]:\n    pass\n";
        assert_format_at(source, expected, 15);
        assert_format_at(expected, expected, 15);
    }
}

//! Ruby conditions that read better with the opposite keyword (RubyMine's "Negative condition in
//! control flow statement" and "'unless' statement with 'else'"): `if !a` ↔ `unless a`,
//! `while !a` ↔ `until a`, and `unless a … else … end` → `if a` with the branches exchanged.

use crate::types::SyntaxRewrite;
use crate::{Ctx, StructureResult};
use ide_core::{Pos, TextEdit};
use tree_sitter::Node;

fn opposite(keyword: &str) -> Option<&'static str> {
    Some(match keyword {
        "if" => "unless",
        "unless" => "if",
        "while" => "until",
        "until" => "while",
        _ => return None,
    })
}

pub(crate) fn rewrite_at(cx: &Ctx, pos: Pos) -> StructureResult<Option<SyntaxRewrite>> {
    let at = cx.lines.byte(pos);
    let Some((statement, keyword, condition)) = statement_at(cx, at) else { return Ok(None) };
    if statement.has_error() {
        return Ok(None);
    }
    let text = cx.text();
    let from = keyword.kind();
    let Some(to) = opposite(from) else { return Ok(None) };
    let alternative = statement.child_by_field_name("alternative");
    let mut edits = vec![(keyword.byte_range(), to.to_owned())];
    match (negated(condition), alternative) {
        // `unless` with an `else` is what this rewrites, not what it makes.
        (_, Some(_)) if from != "unless" => return Ok(None),
        // Ruby has no `unless … elsif`.
        (_, Some(branch)) if branch.kind() == "elsif" => return Ok(None),
        (Some((unary, operand)), _) => {
            edits.push((unary.byte_range(), positive(text, operand)));
        }
        (None, Some(branch)) => {
            let Some(exchange) = exchange_branches(cx, statement, condition, branch)? else { return Ok(None) };
            edits.extend(exchange);
        }
        (None, None) => return Ok(None),
    }
    Ok(Some(SyntaxRewrite {
        from: from.to_owned(),
        to: to.to_owned(),
        edits: edits
            .into_iter()
            .map(|(bytes, new_text)| TextEdit { range: cx.lines.range(bytes.start, bytes.end), new_text })
            .collect(),
    }))
}

/// The innermost conditional or loop (statement or modifier) whose keyword or condition is at
/// `at`, with both.
fn statement_at<'t>(cx: &Ctx<'t>, at: usize) -> Option<(Node<'t>, Node<'t>, Node<'t>)> {
    let root = cx.tree.root_node();
    // The caret may be right behind the keyword or the condition.
    [(at, at + 1), (at.saturating_sub(1), at)].into_iter().find_map(|(a, b)| {
        let mut cur = root.descendant_for_byte_range(a, b.min(cx.text().len()));
        while let Some(n) = cur {
            if let Some(condition) = n.child_by_field_name("condition") {
                let mut cursor = n.walk();
                let keyword = n.children(&mut cursor).find(|c| !c.is_named() && opposite(c.kind()).is_some());
                if let Some(keyword) = keyword
                    && keyword.start_byte() <= at
                    && at <= condition.end_byte()
                {
                    return Some((n, keyword, condition));
                }
            }
            cur = n.parent();
        }
        None
    })
}

/// The negation a condition consists of, and what it negates: `!a`, `not a`, `(!a)`. `!!a` only
/// converts to a boolean.
fn negated(condition: Node) -> Option<(Node, Node)> {
    let mut node = condition;
    while let Some(inner) = sole_child(node) {
        node = inner;
    }
    let (operator, operand) = (node.child_by_field_name("operator")?, node.child_by_field_name("operand")?);
    (node.kind() == "unary" && is_not(operator) && !negates(operand)).then_some((node, operand))
}

fn is_not(operator: Node) -> bool {
    matches!(operator.kind(), "!" | "not")
}

fn negates(node: Node) -> bool {
    node.kind() == "unary" && node.child_by_field_name("operator").is_some_and(is_not)
}

/// What a pair of parentheses holds, when it is one expression and nothing else.
fn sole_child(node: Node) -> Option<Node> {
    (node.kind() == "parenthesized_statements" && node.child_count() == 3).then(|| node.named_child(0)).flatten()
}

/// The text of a negation's operand, without the parentheses only the negation needed.
fn positive(text: &str, operand: Node) -> String {
    let inner = sole_child(operand).filter(|inner| {
        let kind = inner.kind();
        // `while (list.any? do … end)` would lose its block to the loop; an assignment keeps its
        // parentheses by convention; `!(a)then` has nothing else in front of `then`; `a b:` and
        // `a..` would go on in the next line.
        !(kind.ends_with("assignment")
            || kind.ends_with("_modifier")
            || contains(*inner, |n| n.kind() == "do_block")
            || text[operand.byte_range()].contains('\n')
            || text[inner.byte_range()].ends_with([':', '.'])
            || text[operand.end_byte()..].starts_with(char::is_alphanumeric))
    });
    text[inner.unwrap_or(operand).byte_range()].to_owned()
}

/// Calls `visit` with every node below `node`, its parent and its field, in document order;
/// `visit` returns whether to go on below it. A long expression nests too deep for recursion.
fn descend<'t>(node: Node<'t>, mut visit: impl FnMut(Node<'t>, Node<'t>, Option<&str>) -> bool) {
    let mut cursor = node.walk();
    let mut parents = Vec::new();
    if !cursor.goto_first_child() {
        return;
    }
    let mut parent = node;
    loop {
        let child = cursor.node();
        if visit(child, parent, cursor.field_name()) && cursor.goto_first_child() {
            parents.push(parent);
            parent = child;
            continue;
        }
        while !cursor.goto_next_sibling() {
            let Some(outer) = parents.pop() else { return };
            cursor.goto_parent();
            parent = outer;
        }
    }
}

fn contains<'t>(node: Node<'t>, test: impl Fn(Node<'t>) -> bool) -> bool {
    let mut found = test(node);
    descend(node, |n, _, _| {
        found = found || test(n);
        !found
    });
    found
}

type Bytes = std::ops::Range<usize>;

/// The edits that exchange the branches of `if … else … end`; `None` when that is not possible on
/// the text alone.
fn exchange_branches(
    cx: &Ctx,
    statement: Node,
    condition: Node,
    alternative: Node,
) -> StructureResult<Option<[(Bytes, String); 2]>> {
    let text = cx.text();
    let mut cursor = statement.walk();
    let children: Vec<Node> = statement.children(&mut cursor).collect();
    let (Some(end), Some(otherwise)) = (children.last(), alternative.child(0)) else { return Ok(None) };
    // The text of a heredoc opened in the condition follows the condition's line.
    if children.iter().any(|c| c.kind() == "heredoc_body") || contains(condition, is_heredoc) {
        return Ok(None);
    }

    // The first branch starts behind the condition, the comment on its line and `then`.
    let consequence = statement.child_by_field_name("consequence");
    let line_end = text[condition.end_byte()..].find('\n').map_or(text.len(), |i| condition.end_byte() + i);
    let comment = children.iter().find(|c| {
        c.kind() == "comment"
            && c.start_byte() >= condition.end_byte()
            && c.start_byte() < line_end.min(consequence.unwrap_or(alternative).start_byte())
    });
    let then = consequence
        .and_then(|branch| branch.children(&mut branch.walk()).find(|c| c.kind() == "then" && !c.is_named()));
    let start = then.or(comment.copied()).unwrap_or(condition).end_byte();
    // The indentation of `else` and `end` stays where it is.
    let blank = [' ', '\t'];
    let first = start..start + text[start..otherwise.start_byte()].trim_end_matches(blank).len();
    let from = otherwise.end_byte();
    let second = from..from + text[from..end.start_byte()].trim_end_matches(blank).len();
    // `else c end` below a branch with lines of its own.
    if text[first.clone()].ends_with('\n') != text[second.clone()].ends_with('\n') {
        return Ok(None);
    }

    // A heredoc's text has to move with the line that opens it.
    let splits_heredoc = |branch: &Bytes| {
        contains(statement, |n| {
            is_heredoc(n) && branch.contains(&n.start_byte()) && !text[n.end_byte()..branch.end].contains('\n')
        })
    };
    if splits_heredoc(&first) || splits_heredoc(&second) || shares_new_local(cx, statement, condition, &first, &second)?
    {
        return Ok(None);
    }

    // The text of the branch at `to`, which `keyword` follows, separated from that.
    let moved = |branch: &Bytes, to: &Bytes, keyword: &Node| {
        let mut moved = text[branch.clone()].to_owned();
        if to.end == keyword.start_byte() && !moved.ends_with(['\n', ';']) {
            moved.push(' ');
        }
        moved
    };
    let mut now_first = moved(&second, &first, &otherwise);
    let now_second = moved(&first, &second, end);
    let start = now_first.trim_start_matches(blank);
    if comment.is_some() && then.is_none() {
        // Anything else would become a part of the comment.
        if !start.starts_with(['\n', '#']) {
            return Ok(None);
        }
    } else if then.is_none() && !start.starts_with(['\n', ';', '#']) {
        // `else c` needs no separator, `if a c` does.
        now_first.insert_str(0, " then");
    }
    Ok(Some([(first, now_first), (second, now_second)]))
}

fn is_heredoc(node: Node) -> bool {
    node.kind() == "heredoc_beginning"
}

/// A name that is or may be a local variable.
struct Name<'t> {
    at: usize,
    text: &'t str,
    /// It gets its value there: assigned, a parameter, bound by a pattern.
    assigned: bool,
    /// Always a variable of its own block, also where the name is known outside.
    parameter: bool,
    /// The block it is in, whose new variables end with it.
    block: Bytes,
}

/// Whether one branch assigns a new local variable the other reads. Ruby takes a name for a
/// variable only below its first assignment, so the order of the branches decides what it means.
fn shares_new_local(
    cx: &Ctx,
    statement: Node,
    condition: Node,
    first: &Bytes,
    second: &Bytes,
) -> StructureResult<bool> {
    let mut scope = statement;
    while let Some(parent) = scope.parent() {
        scope = parent;
        if opens_scope(scope) {
            break;
        }
    }
    let names = local_names(cx, scope, second.end);
    let mut by_text = std::collections::HashMap::<&str, Vec<&Name>>::new();
    for name in &names {
        by_text.entry(name.text).or_default().push(name);
    }
    for same in by_text.values() {
        cx.check()?;
        // Whether a read in `branch` is of a variable only because of, or once below, `on`.
        let depends = |on: &Bytes, branch: &Bytes| {
            let own = |n: &Name| n.at < condition.end_byte() || branch.contains(&n.at);
            let outer: Vec<_> = same.iter().filter(|n| n.assigned && on.contains(&n.at)).collect();
            // An assignment in a block in `branch` sets a variable known above it, or makes one that
            // ends with the block.
            let uses = |n: &Name| !n.assigned || (!n.parameter && branch.contains(&n.block.start));
            !outer.is_empty()
                && same.iter().filter(|n| branch.contains(&n.at) && uses(n)).any(|used| {
                    outer.iter().any(|n| n.block.contains(&used.at))
                        && !same
                            .iter()
                            .take_while(|n| n.at < used.at)
                            .any(|n| n.assigned && own(n) && n.block.contains(&used.at))
                })
        };
        if depends(first, second) || depends(second, first) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn opens_scope(node: Node) -> bool {
    node.is_named() && matches!(node.kind(), "method" | "singleton_method" | "class" | "module" | "singleton_class")
}

/// The names in `scope` that start before `end`, in document order, without those of the methods
/// and classes in it.
fn local_names<'t>(cx: &Ctx<'t>, scope: Node<'t>, end: usize) -> Vec<Name<'t>> {
    let mut names = Vec::new();
    let mut blocks = vec![scope.byte_range()];
    descend(scope, |node, parent, field| {
        let at = node.start_byte();
        if at >= end || opens_scope(node) {
            return false;
        }
        while blocks.len() > 1 && blocks.last().is_some_and(|b| b.end <= at) {
            blocks.pop();
        }
        if matches!(node.kind(), "block" | "do_block" | "lambda") {
            blocks.push(node.byte_range());
        }
        let kind = parent.kind();
        let is_name = match node.kind() {
            "identifier" => kind != "call" || field != Some("method"),
            // `a(name:)` reads the variable, `in {name:}` assigns it.
            "hash_key_symbol" => parent.child_by_field_name("value").is_none(),
            _ => false,
        };
        if is_name {
            let parameter = kind.ends_with("_parameters") || (kind.ends_with("_parameter") && field != Some("value"));
            let assigned = match kind {
                "assignment" | "operator_assignment" => field == Some("left"),
                "left_assignment_list"
                | "rest_assignment"
                | "destructured_left_assignment"
                | "exception_variable"
                | "keyword_pattern" => true,
                // `^name` in a pattern reads it.
                "variable_reference_pattern" => false,
                _ => parameter || field == Some("pattern") || (kind.ends_with("_pattern") && field != Some("value")),
            };
            names.push(Name {
                at,
                text: &cx.text()[node.byte_range()],
                assigned,
                parameter,
                block: blocks.last().cloned().unwrap_or_default(),
            });
        }
        true
    });
    names
}

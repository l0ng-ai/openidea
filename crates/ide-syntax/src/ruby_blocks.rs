//! The two ways to write a Ruby block, `{ … }` and `do … end`, converted into each other (as
//! RubyMine's intention action does).

use crate::types::SyntaxRewrite;
use crate::{Ctx, StructureResult};
use ide_core::{Pos, TextEdit};
use tree_sitter::{Node, Tree};

/// Rewrites the block whose delimiter or parameters are at `pos`. `with_tree` parses a text.
///
/// `do` belongs to the leftmost call without parentheses, `{` to the nearest one: `puts a.map { }`
/// and `puts a.map do end` give the block to different methods. So the rewrite is offered only
/// where no other call can take the block and it is still in the same place in the parsed result.
pub(crate) fn rewrite_at(
    cx: &Ctx,
    pos: Pos,
    with_tree: impl FnOnce(&str, &dyn Fn(&Tree) -> bool) -> StructureResult<bool>,
) -> StructureResult<Option<SyntaxRewrite>> {
    let text = cx.text();
    let Some((block, open, close)) = block_at(cx, cx.lines.byte(pos)) else { return Ok(None) };
    if block.has_error() || !takes_braces(block) || do_goes_further(block) {
        return Ok(None);
    }
    let to_do = block.kind() == "block";
    let (from, to) = if to_do { ("{ }", "do end") } else { ("do end", "{ }") };
    let (mut opening, mut closing) = if to_do { ("do".to_owned(), "end".to_owned()) } else { ("{".into(), "}".into()) };
    // The end of the new block, without a space added behind it.
    let mut gap = 0;
    let mut end = block.end_byte() + opening.len() + closing.len() - open.byte_range().len() - close.byte_range().len();
    if to_do {
        let spaced = |c: char| c.is_whitespace() || c == ';';
        if !text[..open.start_byte()].ends_with(char::is_whitespace) {
            opening.insert(0, ' ');
            end += 1;
        }
        if !text[open.end_byte()..].starts_with(spaced) {
            opening.push(' ');
            end += 1;
        }
        if open.end_byte() < close.start_byte() && !text[..close.start_byte()].ends_with(spaced) {
            closing.insert(0, ' ');
            end += 1;
        }
        // `endif`, `end?`, `end:` would be one word; `end::A` is not.
        let rest = &text[close.end_byte()..];
        if rest.starts_with(|c: char| c.is_alphanumeric() || !c.is_ascii() || matches!(c, '_' | '?' | '!' | ':'))
            && !rest.starts_with("::")
        {
            closing.push(' ');
            gap = 1;
        }
    }

    let result = [
        &text[..open.start_byte()],
        &opening,
        &text[open.end_byte()..close.start_byte()],
        &closing,
        &text[close.end_byte()..],
    ]
    .concat();
    let start = open.start_byte() + usize::from(opening.starts_with(' '));
    let same = with_tree(&result, &|tree| {
        let root = tree.root_node();
        let found = root.descendant_for_byte_range(start, start + 1).and_then(|n| n.parent());
        let Some(new) = found.filter(|n| n.byte_range() == (start..end)) else { return false };
        root.has_error() == cx.tree.root_node().has_error()
            && takes_braces(new)
            && surroundings(new, gap).eq(surroundings(block, 0))
    })?;
    let edit = |node: Node, new_text| TextEdit { range: cx.lines.range(node.start_byte(), node.end_byte()), new_text };
    Ok(same.then(|| SyntaxRewrite {
        from: from.to_owned(),
        to: to.to_owned(),
        edits: vec![edit(open, opening), edit(close, closing)],
    }))
}

/// The innermost block with `at` on its `{ |x|` or `do |x|`, or on what closes it;
/// with both delimiters.
fn block_at<'t>(cx: &Ctx<'t>, at: usize) -> Option<(Node<'t>, Node<'t>, Node<'t>)> {
    let root = cx.tree.root_node();
    // The caret may be right behind a delimiter.
    [(at, at + 1), (at.saturating_sub(1), at)].into_iter().find_map(|(a, b)| {
        let mut cur = root.descendant_for_byte_range(a, b.min(cx.text().len()));
        while let Some(n) = cur {
            if matches!(n.kind(), "block" | "do_block")
                && let (Some(open), Some(close)) = (n.child(0), n.child(n.child_count().saturating_sub(1)))
            {
                let head = n.child_by_field_name("parameters").unwrap_or(open).end_byte();
                if (open.start_byte()..=head).contains(&at) || (close.start_byte()..=close.end_byte()).contains(&at) {
                    return Some((n, open, close));
                }
            }
            cur = n.parent();
        }
        None
    })
}

/// Whether the block could be one in braces: those hold no `rescue` or `ensure`, and never belong
/// to a call without parentheses around its arguments (`it "works" do`).
fn takes_braces(block: Node) -> bool {
    let arguments = block.parent().and_then(|call| call.child_by_field_name("arguments"));
    let body = block.child_by_field_name("body");
    arguments.and_then(|a| a.child(0)).is_none_or(|first| first.kind() == "(")
        && body.is_none_or(|body| {
            !body.children(&mut body.walk()).any(|c| c.is_named() && matches!(c.kind(), "rescue" | "ensure" | "else"))
        })
}

/// Whether Ruby would give a `do` here to a call or loop further out, whatever is in between:
/// the arguments of a call without parentheses (`a x ? b { } : c`) and the head of a loop. The
/// grammar doesn't always see that. A lambda keeps its `do` in arguments.
fn do_goes_further(block: Node) -> bool {
    let Some(mut inner) = block.parent() else { return false };
    let is_lambda = inner.kind() == "lambda";
    while let Some(outer) = inner.parent() {
        let first = inner.child(0).map_or("", |n| n.kind());
        let jump = matches!(outer.kind(), "return" | "break" | "next");
        match inner.kind() {
            "do_block" | "method" | "singleton_method" | "class" | "singleton_class" | "module" => return false,
            _ if matches!(first, "(" | "[" | "{" | "#{") => return false,
            "argument_list" if !jump && !is_lambda => return true,
            _ => {}
        }
        if matches!(outer.kind(), "while" | "until" | "for") && outer.child_by_field_name("body") != Some(inner) {
            return true;
        }
        inner = outer;
    }
    false
}

/// The nodes around a block, each with its start and the distance of its end from the block's,
/// `gap` bytes behind the block not counted.
fn surroundings<'t>(block: Node<'t>, gap: usize) -> impl Iterator<Item = (&'static str, usize, usize)> + 't {
    let end = block.end_byte();
    std::iter::successors(block.parent(), Node::parent)
        .map(move |n| (n.kind(), n.start_byte(), (n.end_byte() - end).saturating_sub(gap)))
}

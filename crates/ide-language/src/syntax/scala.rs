//! Scala highlighting tweaks over the grammar's query: Scaladoc tags and the
//! identifiers inside string interpolations, which tree-sitter parses as code
//! inside a string.

use super::highlight::{NONE, SyntaxHighlightKind, kind_value};
use tree_sitter::{Node, Tree};

/// Post-processes the query's paint buffer (byte-indexed, `NONE` or `kind_value`).
pub(super) fn adjust(tree: &Tree, text: &str, painted: &mut [u8]) {
    let mut stack = vec![tree.root_node()];
    while let Some(node) = stack.pop() {
        match node.kind() {
            "block_comment" if text[node.byte_range()].starts_with("/**") => scaladoc_tags(text, node, painted),
            "interpolation" => interpolation_identifiers(node, painted),
            "annotation" => {
                if let Some(name) = node.child_by_field_name("name") {
                    painted[name.byte_range()].fill(kind_value(SyntaxHighlightKind::Attribute));
                }
            }
            _ => {}
        }
        let mut cursor = node.walk();
        stack.extend(node.children(&mut cursor));
    }
}

/// `@param`, `@return` and the other Scaladoc tags of a `/** … */` comment.
fn scaladoc_tags(text: &str, node: Node, painted: &mut [u8]) {
    let bytes = text.as_bytes();
    let range = node.byte_range();
    let tag = kind_value(SyntaxHighlightKind::DocCommentTag);
    let mut i = range.start;
    while i < range.end {
        if bytes[i] == b'@' && (i == range.start || !bytes[i - 1].is_ascii_alphanumeric()) {
            let start = i;
            i += 1;
            while i < range.end && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            if i > start + 1 && bytes[start + 1].is_ascii_alphabetic() {
                painted[start..i].fill(tag);
            }
        } else {
            i += 1;
        }
    }
}

/// Identifiers inside `$name` / `${…}` interpolations: the query clears the
/// enclosing string paint, and unpainted identifiers get the variable colour.
fn interpolation_identifiers(node: Node, painted: &mut [u8]) {
    let variable = kind_value(SyntaxHighlightKind::Variable);
    let mut stack = vec![node];
    while let Some(n) = stack.pop() {
        if n.kind() == "identifier" {
            let range = n.byte_range();
            if range.start < range.end && painted[range.clone()].iter().all(|&v| v == NONE) {
                painted[range].fill(variable);
            }
        }
        let mut cursor = n.walk();
        stack.extend(n.children(&mut cursor));
    }
}

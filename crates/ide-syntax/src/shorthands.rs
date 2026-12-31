//! Which side of a JavaScript / TypeScript shorthand (`{ title }`) a rename means.
//!
//! A shorthand names a property and a variable at once. tsserver, asked to rename without
//! aliases (so that an imported name is renamed where it is declared too), replaces it as a
//! whole. It also follows a renamed property into the variable that `const { title } = props`
//! declares, but not into every use of that variable. The scopes of the file tell which side
//! was meant: the variable's, when its own declaration is renamed; the property's otherwise.

use crate::{Ctx, ShorthandEdit, ShorthandEdits, StructureResult};
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use tree_sitter::Node;

const LITERAL: &str = "shorthand_property_identifier";
const PATTERN: &str = "shorthand_property_identifier_pattern";

/// Nodes that hold their own parameters and `var`s.
const FUNCTIONS: &[&str] = &[
    "function_declaration",
    "generator_function_declaration",
    "function_expression",
    "generator_function",
    "arrow_function",
    "method_definition",
    "class_static_block",
    "function_signature",
    "method_signature",
    "abstract_method_signature",
    "call_signature",
    "construct_signature",
    "function_type",
    "constructor_type",
];

/// Other nodes that hold `let`, `const`, classes and functions.
const BLOCKS: &[&str] = &["statement_block", "switch_body", "for_statement", "for_in_statement", "catch_clause"];

/// Where the rename was asked for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Origin {
    /// At this byte of the analysed text.
    Here(usize),
    /// In the same file, outside the analysed `<script>` region (a template).
    Template,
    Elsewhere,
}

pub(crate) fn has_shorthands(grammar: &str) -> bool {
    matches!(grammar, "javascript" | "typescript" | "tsx")
}

/// `false` when the text around `name` rules a shorthand out.
pub(crate) fn may_be_shorthand(text: &str, name: &Range<usize>) -> bool {
    let after = text[name.end..].trim_start();
    // A line above may end in a comment.
    let line = text[..name.start].rsplit('\n').next().unwrap_or("").trim_end();
    after.starts_with([',', '}', '=', '/']) && (line.is_empty() || line.ends_with(['{', ',', '/']))
}

enum Role<'t> {
    /// A declaration living in this scope.
    Declares(Node<'t>),
    Refers,
    /// Not a variable (`a` in `import { a as b }`).
    Other,
}

/// A variable: every declaration of the name in one scope.
struct Binding<'t> {
    declarations: Vec<Node<'t>>,
    /// Seen from outside the analysed text: exported, or used by the file's template.
    shared: bool,
}

/// The edit for each of `renamed` (the bytes a rename replaces, all spelling one name), and
/// whether that is certain. `template`: the rename also edits the file outside this text.
pub(crate) fn split(
    cx: &Ctx,
    renamed: &[Range<usize>],
    origin: Origin,
    template: bool,
) -> StructureResult<ShorthandEdits> {
    let root = cx.tree.root_node();
    let text = cx.text();
    let whole =
        |certain| Ok(ShorthandEdits { name: String::new(), edits: vec![ShorthandEdit::Whole; renamed.len()], certain });
    let nodes: Vec<Option<Node>> = renamed.iter().map(|r| name_node(root, r.clone())).collect();
    let Some(name) =
        nodes.iter().flatten().find(|n| is_shorthand(n)).map(|n| &text[n.byte_range()]).filter(|n| !n.is_empty())
    else {
        return whole(true);
    };
    if hides_scopes(root, text, name) {
        return whole(false);
    }

    let mut bindings: HashMap<usize, Binding> = HashMap::new();
    let mut references = Vec::new();
    for (i, (at, _)) in text.match_indices(name).enumerate() {
        if i % 1024 == 0 {
            cx.check()?;
        }
        let Some(node) = name_node(root, at..at + name.len()) else { continue };
        match role(node) {
            Role::Declares(scope) => {
                let shared = scope.parent().is_none() && template || is_exported(node);
                let binding =
                    bindings.entry(scope.id()).or_insert_with(|| Binding { declarations: Vec::new(), shared: false });
                binding.declarations.push(node);
                binding.shared |= shared;
            }
            Role::Refers => references.push(node),
            Role::Other => {}
        }
    }
    let mut owner: HashMap<usize, usize> = HashMap::new();
    for (scope, binding) in &bindings {
        owner.extend(binding.declarations.iter().map(|d| (d.id(), *scope)));
    }
    for node in references {
        let mut scope = node.parent();
        while let Some(s) = scope {
            if let Some(binding) = bindings.get_mut(&s.id()) {
                binding.shared |= node.parent().is_some_and(|p| p.kind() == "export_specifier");
                owner.insert(node.id(), s.id());
                break;
            }
            scope = s.parent();
        }
    }

    let target = match origin {
        Origin::Here(at) => owner_at(root, at, &owner),
        Origin::Template | Origin::Elsewhere => None,
    };
    let edited: HashSet<usize> = nodes.iter().flatten().map(Node::id).collect();
    let mut certain = true;
    let edits = nodes
        .iter()
        .map(|node| {
            let Some(node) = node else { return ShorthandEdit::Whole };
            let shorthand = is_shorthand(node);
            let Some(scope) = owner.get(&node.id()) else {
                // A global, or a variable of the file's other script.
                certain &= !shorthand;
                return ShorthandEdit::Whole;
            };
            let binding = &bindings[scope];
            let declarations = || binding.declarations.iter().filter(|d| edited.contains(&d.id()));
            if declarations().any(|d| d.kind() != PATTERN) {
                return if shorthand { ShorthandEdit::Variable } else { ShorthandEdit::Whole };
            }
            let destructured = declarations().next().is_some();
            // Renaming `title` of `const { title } = props` itself renames the property with it.
            let both = destructured && (binding.shared || target == Some(*scope));
            if both {
                certain &= !shorthand || binding.declarations.contains(node);
                return ShorthandEdit::Whole;
            }
            match (shorthand, destructured) {
                (true, _) => ShorthandEdit::Property,
                (false, true) => ShorthandEdit::Keep,
                (false, false) => ShorthandEdit::Whole,
            }
        })
        .collect();
    Ok(ShorthandEdits { name: name.to_owned(), edits, certain })
}

/// Whether a syntax error may hide a declaration or a use of `name`, or a scope. The grammar
/// also rejects some valid code (`vi.fn<typeof import("./a")>()`), which hides neither.
fn hides_scopes(root: Node, text: &str, name: &str) -> bool {
    let mut stack = vec![root];
    let mut cursor = root.walk();
    while let Some(node) = stack.pop() {
        if node.is_missing() {
            if matches!(node.kind(), "{" | "}") {
                return true;
            }
        } else if node.is_error() {
            let code = &text[node.byte_range()];
            if code.contains(['{', '}']) || code.contains(name) {
                return true;
            }
        } else if node.has_error() {
            stack.extend(node.children(&mut cursor));
        }
    }
    false
}

fn is_shorthand(node: &Node) -> bool {
    matches!(node.kind(), LITERAL | PATTERN)
}

/// The identifier spanning exactly `range`.
fn name_node(root: Node, range: Range<usize>) -> Option<Node> {
    root.descendant_for_byte_range(range.start, range.end).filter(|n| {
        n.byte_range() == range && (is_shorthand(n) || matches!(n.kind(), "identifier" | "type_identifier"))
    })
}

/// The scope of the variable named at `at`, the caret touching it on either side.
fn owner_at(root: Node, at: usize, owner: &HashMap<usize, usize>) -> Option<usize> {
    [Some((at, at + 1)), at.checked_sub(1).map(|b| (b, at))]
        .into_iter()
        .flatten()
        .filter_map(|(from, to)| root.descendant_for_byte_range(from, to))
        .find_map(|n| owner.get(&n.id()).copied())
}

fn is_field(node: Node, parent: Node, field: &str) -> bool {
    parent.child_by_field_name(field) == Some(node)
}

fn role(node: Node) -> Role {
    let Some(parent) = node.parent() else { return Role::Other };
    let named = is_field(node, parent, "name");
    let special = match parent.kind() {
        "function_declaration"
        | "generator_function_declaration"
        | "function_signature"
        | "class_declaration"
        | "abstract_class_declaration"
        | "enum_declaration"
        | "internal_module"
            if named =>
        {
            Some(enclosing(parent, false))
        }
        "function_expression" | "generator_function" | "class" if named => Some(Some(parent)),
        "import_specifier" if named && parent.child_by_field_name("alias").is_some() => Some(None),
        "import_specifier" | "import_clause" | "namespace_import" | "import_require_clause" | "import_alias" => {
            Some(enclosing(parent, false))
        }
        "export_specifier" => {
            let from = parent.parent().and_then(|clause| clause.parent());
            let reexport = from.is_some_and(|s| s.child_by_field_name("source").is_some());
            (!named || reexport).then_some(None)
        }
        "namespace_export" | "index_signature" => Some(None),
        _ => None,
    };
    if let Some(special) = special {
        return special.map_or(Role::Other, Role::Declares);
    }
    // Types live beside variables: only a class is both, and it is declared above.
    if node.kind() == "type_identifier" {
        return Role::Other;
    }
    // Out of the destructuring around it.
    let (mut cur, mut parent) = (node, parent);
    loop {
        let inside = match parent.kind() {
            "object_pattern" | "array_pattern" | "rest_pattern" => true,
            "pair_pattern" => is_field(cur, parent, "value"),
            "object_assignment_pattern" | "assignment_pattern" => is_field(cur, parent, "left"),
            _ => false,
        };
        let Some(next) = parent.parent().filter(|_| inside) else { break };
        (cur, parent) = (parent, next);
    }
    let scope = match parent.kind() {
        "variable_declarator" if is_field(cur, parent, "name") => {
            enclosing(parent, parent.parent().is_some_and(|d| d.kind() == "variable_declaration"))
        }
        "for_in_statement" if is_field(cur, parent, "left") => match parent.child_by_field_name("kind") {
            Some(kind) if kind.kind() == "var" => enclosing(parent, true),
            Some(_) => Some(parent),
            None => None,
        },
        "required_parameter" | "optional_parameter" if is_field(cur, parent, "pattern") => enclosing(parent, true),
        "formal_parameters" => enclosing(parent, true),
        "arrow_function" if is_field(cur, parent, "parameter") => Some(parent),
        "catch_clause" if is_field(cur, parent, "parameter") => Some(parent),
        _ => None,
    };
    scope.map_or(Role::Refers, Role::Declares)
}

/// The nearest scope around `node`; the one a `var` belongs to with `function`.
fn enclosing(node: Node, function: bool) -> Option<Node> {
    let mut cur = node.parent()?;
    loop {
        let Some(parent) = cur.parent() else { return Some(cur) };
        let namespace = matches!(parent.kind(), "internal_module" | "module") && cur.kind() == "statement_block";
        if FUNCTIONS.contains(&cur.kind()) || namespace || !function && BLOCKS.contains(&cur.kind()) {
            return Some(cur);
        }
        cur = parent;
    }
}

/// Whether the declaration naming `node` starts with `export`.
fn is_exported(node: Node) -> bool {
    let mut cur = node;
    while let Some(parent) = cur.parent() {
        match parent.kind() {
            "export_statement" => return true,
            "variable_declarator" | "lexical_declaration" | "variable_declaration" => {}
            k if k.ends_with("_pattern") => {}
            _ => return false,
        }
        cur = parent;
    }
    false
}

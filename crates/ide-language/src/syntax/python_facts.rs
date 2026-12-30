//! Python class facts the inheritance inspections need: base names as written, parameter
//! lists, decorator semantics and what a method body does. They come from the syntax tree in
//! one pass, so the frontend reasons about the inheritance graph without parsing source text.
//!
//! Deliberately small: a fact exists here only when a check can decide it without guessing.

use super::lines::LineIndex;
use crate::{LanguageId, Syntax};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use tree_sitter::{Node, Tree};

/// One Python module's classes, in source order.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PythonFacts {
    pub classes: Vec<PythonClassFacts>,
    /// `# noinspection` comments, in source order.
    pub suppressions: Vec<PythonSuppression>,
    /// Names that shadow a binding from an outer scope, in source order.
    pub shadowings: Vec<PythonShadowing>,
}

/// A name that shadows a binding from an enclosing scope.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PythonShadowing {
    pub name: String,
    /// The shadowing identifier (selection range).
    pub selection: crate::Range,
    /// The statement or definition the warning belongs to, for `# noinspection`.
    pub statement: crate::Range,
}

/// A `# noinspection Id1,Id2` comment (PyCharm's) and the code it covers: the statement
/// right below it (a whole `def` / `class` with its decorators), or the whole file when it
/// sits among the file's leading comments, followed by a blank line.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PythonSuppression {
    pub ids: Vec<String>,
    pub range: crate::Range,
}

/// A class definition and the methods it declares.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PythonClassFacts {
    pub name: String,
    /// The class name identifier (selection range).
    pub selection: crate::Range,
    /// First line of the definition, its decorators included.
    pub definition_line: u32,
    /// Base names as written, a qualified name reduced to its last segment.
    pub bases: Vec<String>,
    pub methods: Vec<PythonMethodFacts>,
    /// Names its methods assign on their receiver (`self.size = 0`), which the outline lacks.
    pub attributes: Vec<String>,
}

/// A method definition the inspections can reason about.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PythonMethodFacts {
    pub name: String,
    /// The method name identifier (selection range).
    pub selection: crate::Range,
    /// First line of the definition, its decorators included.
    pub definition_line: u32,
    /// Parameter names in order; `None` for a form whose forwarding cannot be compared
    /// (`*args`, `**kwargs`, keyword-only, positional-only).
    pub params: Option<Vec<String>>,
    /// Decorated with `abstractmethod` (`abc.abstractmethod` included).
    pub abstract_method: bool,
    /// Decorated with `override` from `typing` / `typing_extensions`.
    pub override_decorated: bool,
    pub body: MethodBody,
    /// For 'Method may be static': the receiver parameter up to the next parameter (what
    /// Make method static deletes), when the method is undecorated and not a dunder, and its
    /// body does more than `pass`, `...`, a docstring or one `raise` without ever naming the
    /// receiver, `super` or `__class__`.
    pub unused_receiver: Option<crate::Range>,
}

/// What a method body does, for the shapes a check can decide without guessing.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum MethodBody {
    /// `pass`, `...`, a docstring, or nothing at all.
    Empty,
    /// Exactly one `super().name(args)` call, optionally `return`ed.
    SuperCall { returns: bool, target: String, args: Vec<String> },
    /// Anything else.
    Other,
}

/// An attribute assigned on a method's receiver (`self.size = 0`), with the positions the
/// outline needs: the whole assignment and the attribute identifier.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct PythonAttribute {
    pub(super) name: String,
    pub(super) range: crate::Range,
    pub(super) selection: crate::Range,
}

impl Syntax {
    /// The classes of a Python `text` with the facts the inheritance checks need.
    /// Every other language returns an empty result.
    pub fn python_facts(&self, lang: &LanguageId, text: &str) -> PythonFacts {
        self.analyze(lang, text, |g, tree, text| (g.spec.name == "python").then(|| extract(tree, text)))
            .unwrap_or_default()
    }
}

pub(super) fn extract(tree: &Tree, text: &str) -> PythonFacts {
    let idx = LineIndex::new(text);
    let mut bindings = Vec::new();
    let mut class_nodes: Vec<Node<'_>> = Vec::new();
    let mut cursor = tree.walk();
    visit(&mut cursor, &mut |node| match node.kind() {
        "import_from_statement" => ImportBindings::collect_bindings(node, text, &mut bindings),
        "class_definition" => class_nodes.push(node),
        _ => {}
    });
    let imports = ImportBindings { bindings };
    let mut classes = Vec::new();
    for node in class_nodes {
        let Some(name_node) = node.child_by_field_name("name") else { continue };
        let name = text_of(name_node, text);
        if name.is_empty() {
            continue;
        }
        classes.push(PythonClassFacts {
            name,
            selection: idx.range(name_node.start_byte(), name_node.end_byte()),
            definition_line: definition_line(node),
            bases: super::inheritance::class_base_names(node, text),
            methods: methods_of(node, text, &idx, &imports),
            attributes: attributes_of(node, text, &idx).into_iter().map(|attribute| attribute.name).collect(),
        });
    }
    PythonFacts {
        classes,
        suppressions: suppressions(tree, text, &idx),
        shadowings: collect_shadowings(tree, text, &idx),
    }
}

/// The row a definition starts on: its first decorator's when it has one.
fn definition_line(definition: Node) -> u32 {
    let start = definition.parent().filter(|p| p.kind() == "decorated_definition").unwrap_or(definition);
    start.start_position().row as u32
}

/// The ids of a `# noinspection` comment, or `None` for any other comment.
fn noinspection_ids(comment: &str) -> Option<Vec<String>> {
    let rest = comment.strip_prefix('#')?.trim_start().strip_prefix("noinspection")?;
    if !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let ids: Vec<String> = rest.split(',').map(str::trim).filter(|id| !id.is_empty()).map(str::to_owned).collect();
    (!ids.is_empty()).then_some(ids)
}

fn suppressions(tree: &Tree, text: &str, idx: &LineIndex) -> Vec<PythonSuppression> {
    if !text.contains("noinspection") {
        return Vec::new();
    }
    let root = tree.root_node();
    let lines: Vec<&str> = text.split('\n').collect();
    let starts: Vec<usize> =
        lines.iter().scan(0, |at, line| Some(std::mem::replace(at, *at + line.len() + 1))).collect();
    let is_comment = |row: usize| lines[row].trim_start().starts_with('#');
    let first_statement = {
        let mut cursor = root.walk();
        let first = root.named_children(&mut cursor).find(|n| n.kind() != "comment");
        first.map(|n| n.start_position().row)
    };
    let mut out = Vec::new();
    let mut cursor = tree.walk();
    visit(&mut cursor, &mut |node| {
        if node.kind() != "comment" {
            return;
        }
        let row = node.start_position().row;
        // Only a comment on a line of its own: a trailing one belongs to its code.
        if !lines[row][..node.start_position().column].trim().is_empty() {
            return;
        }
        let Some(ids) = noinspection_ids(&text[node.byte_range()]) else { return };
        // Several comments may stack up above one statement.
        let mut next = row + 1;
        while next < lines.len() && is_comment(next) {
            next += 1;
        }
        let blank_after = next >= lines.len() || lines[next].trim().is_empty();
        let range = if blank_after && first_statement.is_none_or(|first| row < first) {
            idx.range(0, text.len())
        } else if blank_after {
            return;
        } else {
            let indent = indent_len(lines[next]);
            if indent != node.start_position().column {
                return;
            }
            let Some(statement) = statement_at(root, starts[next] + indent) else { return };
            idx.range(statement.start_byte(), statement.end_byte())
        };
        out.push(PythonSuppression { ids, range });
    });
    out
}

fn indent_len(line: &str) -> usize {
    line.len() - line.trim_start().len()
}

/// The outermost node starting at `byte` below the enclosing block: the whole statement
/// (a decorated definition included) that begins there.
fn statement_at(root: Node, byte: usize) -> Option<Node> {
    let mut node = root.descendant_for_byte_range(byte, byte)?;
    while let Some(parent) = node.parent() {
        if parent.start_byte() != byte || matches!(parent.kind(), "module" | "block") {
            break;
        }
        node = parent;
    }
    (node.start_byte() == byte && node.parent().is_some_and(|p| matches!(p.kind(), "module" | "block"))).then_some(node)
}

/// The definitions of the methods declared directly in `class`, each with the member it is in:
/// itself, or the `decorated_definition` around it.
fn method_definitions(class: Node) -> Vec<(Node, Node)> {
    let Some(body) = class.child_by_field_name("body") else { return Vec::new() };
    let mut cursor = body.walk();
    body.named_children(&mut cursor)
        .filter_map(|member| {
            let method = match member.kind() {
                "function_definition" => member,
                "decorated_definition" => member.child_by_field_name("definition")?,
                _ => return None,
            };
            (method.kind() == "function_definition").then_some((member, method))
        })
        .collect()
}

/// The attributes the methods of `class` assign on their first parameter, each once, in source
/// order, with the assignment and attribute-name ranges the outline shows.
fn attributes_of(class: Node, text: &str, idx: &LineIndex) -> Vec<PythonAttribute> {
    let mut out: Vec<PythonAttribute> = Vec::new();
    for (_, method) in method_definitions(class) {
        let Some(params) = method.child_by_field_name("parameters") else { continue };
        let Some(receiver) = params.named_child(0).and_then(|p| match p.kind() {
            "identifier" => Some(p),
            "typed_parameter" => p.named_child(0).filter(|n| n.kind() == "identifier"),
            _ => None,
        }) else {
            continue;
        };
        let receiver = &text[receiver.byte_range()];
        let Some(body) = method.child_by_field_name("body") else { continue };
        let mut cursor = body.walk();
        visit(&mut cursor, &mut |node| {
            if node.kind() != "assignment" {
                return;
            }
            let Some(left) = node.child_by_field_name("left") else { return };
            let mut inner = left.walk();
            let targets = match left.kind() {
                "pattern_list" | "tuple_pattern" | "list_pattern" => left.named_children(&mut inner).collect(),
                _ => vec![left],
            };
            for target in targets {
                let field = |name| target.child_by_field_name(name);
                if target.kind() == "attribute"
                    && field("object").is_some_and(|object| &text[object.byte_range()] == receiver)
                    && let Some(name_node) = field("attribute")
                    && let Some(name) = text.get(name_node.byte_range())
                    && !out.iter().any(|known| known.name == name)
                {
                    out.push(PythonAttribute {
                        name: name.to_owned(),
                        range: idx.range(node.start_byte(), node.end_byte()),
                        selection: idx.range(name_node.start_byte(), name_node.end_byte()),
                    });
                }
            }
        });
    }
    out
}

/// Each class's receiver-assigned attributes, keyed by the class name's selection range, in
/// source order, for the syntax outline to nest under its class.
pub(super) fn outline_attributes(
    tree: &Tree,
    text: &str,
    idx: &LineIndex,
) -> Vec<(crate::Range, Vec<PythonAttribute>)> {
    let mut out = Vec::new();
    let mut cursor = tree.walk();
    visit(&mut cursor, &mut |node| {
        if node.kind() != "class_definition" {
            return;
        }
        let Some(name) = node.child_by_field_name("name") else { return };
        let attributes = attributes_of(node, text, idx);
        if !attributes.is_empty() {
            out.push((idx.range(name.start_byte(), name.end_byte()), attributes));
        }
    });
    out
}

/// The methods declared directly in `class`.
fn methods_of(class: Node, text: &str, idx: &LineIndex, imports: &ImportBindings) -> Vec<PythonMethodFacts> {
    let mut out = Vec::new();
    for (member, method) in method_definitions(class) {
        let Some(name_node) = method.child_by_field_name("name") else { continue };
        let name = text_of(name_node, text);
        if name.is_empty() {
            continue;
        }
        let decorators = decorators_of(method, text);
        out.push(PythonMethodFacts {
            selection: idx.range(name_node.start_byte(), name_node.end_byte()),
            definition_line: member.start_position().row as u32,
            params: parameters_of(method, text),
            abstract_method: decorators.iter().any(|d| last_segment(d) == "abstractmethod"),
            override_decorated: decorators.iter().any(|d| imports.is_typing_override(d)),
            body: body_of(method, text),
            unused_receiver: if decorators.is_empty() && !is_dunder(&name) {
                unused_receiver(method, text).map(|(start, end)| idx.range(start, end))
            } else {
                None
            },
            name,
        });
    }
    out
}

fn is_dunder(name: &str) -> bool {
    name.len() > 4 && name.starts_with("__") && name.ends_with("__")
}

/// The bytes Make method static deletes: the receiver up to the next parameter (or up to the
/// closing parenthesis), when the body does real work without naming the receiver.
fn unused_receiver(function: Node, text: &str) -> Option<(usize, usize)> {
    let body = function.child_by_field_name("body")?;
    let statements: Vec<Node> = statements_of(body).into_iter().filter(|s| !is_string(*s)).collect();
    // Stubs and placeholders (`pass`, `...`, `raise NotImplementedError`) are meant to be overridden.
    if statements.iter().all(|s| is_noop(*s))
        || matches!(statements.as_slice(), [only] if only.kind() == "raise_statement")
    {
        return None;
    }
    let params = function.child_by_field_name("parameters")?;
    let mut cursor = params.walk();
    let mut named = params.named_children(&mut cursor);
    let receiver = named.next()?;
    let name = match receiver.kind() {
        "identifier" => receiver,
        "typed_parameter" => receiver.named_child(0).filter(|n| n.kind() == "identifier")?,
        _ => return None,
    };
    let name = &text[name.byte_range()];
    let next = named.next();
    if next.is_some_and(|n| matches!(n.kind(), "positional_separator" | "keyword_separator")) {
        return None;
    }
    let mut cursor = body.walk();
    let used = visit_until(&mut cursor, &mut |node| {
        node.kind() == "identifier"
            && matches!(&text[node.byte_range()], n if n == name || n == "super" || n == "__class__")
    });
    if used {
        return None;
    }
    let end = next.map_or(params.end_byte() - 1, |n| n.start_byte());
    Some((receiver.start_byte(), end))
}

/// The parameter names of a `function_definition`, or `None` when the signature contains a
/// form whose forwarding cannot be compared without guessing.
fn parameters_of(function: Node, text: &str) -> Option<Vec<String>> {
    let params = function.child_by_field_name("parameters")?;
    let mut names = Vec::new();
    let mut cursor = params.walk();
    for param in params.named_children(&mut cursor) {
        let name = match param.kind() {
            "identifier" => text_of(param, text),
            "typed_parameter" | "default_parameter" | "typed_default_parameter" => {
                let named = param
                    .child_by_field_name("name")
                    .or_else(|| param.child_by_field_name("pattern"))
                    .or_else(|| param.named_child(0))?;
                if named.kind() != "identifier" {
                    return None;
                }
                text_of(named, text)
            }
            // `*args`, `**kwargs`, `/`, `*`: the call form cannot be compared textually.
            _ => return None,
        };
        if !name.is_empty() {
            names.push(name);
        }
    }
    Some(names)
}

/// A `function_definition`'s body, classified into the shapes a check can decide.
fn body_of(function: Node, text: &str) -> MethodBody {
    let Some(body) = function.child_by_field_name("body") else { return MethodBody::Empty };
    // A docstring is not a statement the checks care about.
    let statements: Vec<Node> = statements_of(body).into_iter().filter(|s| !is_string(*s)).collect();
    if statements.is_empty() || statements.iter().all(|s| is_noop(*s)) {
        return MethodBody::Empty;
    }
    let [only] = statements.as_slice() else { return MethodBody::Other };
    let call = match only.kind() {
        "expression_statement" => (only.named_child(0), false),
        "return_statement" => (only.named_child(0), true),
        _ => (None, false),
    };
    match call {
        (Some(call), returns) if is_super_call(call, text) => {
            let target = call
                .child_by_field_name("function")
                .and_then(|f| f.child_by_field_name("attribute"))
                .map(|a| text_of(a, text))
                .unwrap_or_default();
            let args = call
                .child_by_field_name("arguments")
                .map(|args| {
                    let mut cursor = args.walk();
                    args.named_children(&mut cursor).map(|a| text_of(a, text)).collect()
                })
                .unwrap_or_default();
            MethodBody::SuperCall { returns, target, args }
        }
        _ => MethodBody::Other,
    }
}

/// Whether `node` is a `super().name(...)` call.
fn is_super_call(node: Node, text: &str) -> bool {
    if node.kind() != "call" {
        return false;
    }
    let Some(function) = node.child_by_field_name("function") else { return false };
    if function.kind() != "attribute" {
        return false;
    }
    function.child_by_field_name("object").is_some_and(|object| {
        object.kind() == "call"
            && object
                .child_by_field_name("function")
                .is_some_and(|f| f.kind() == "identifier" && text_of(f, text) == "super")
    })
}

/// Whether `statement` is `pass` or a bare `...`.
fn is_noop(statement: Node) -> bool {
    match statement.kind() {
        "pass_statement" => true,
        "expression_statement" => statement.named_child(0).is_some_and(|child| child.kind() == "ellipsis"),
        _ => false,
    }
}

/// A string expression statement: a docstring.
fn is_string(statement: Node) -> bool {
    statement.kind() == "expression_statement" && statement.named_child(0).is_some_and(|child| child.kind() == "string")
}

/// The statements of a `block`, comments excluded.
fn statements_of(block: Node) -> Vec<Node> {
    let mut cursor = block.walk();
    block.named_children(&mut cursor).filter(|child| child.kind() != "comment").collect()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ScopeKind {
    Module,
    Class,
    Function,
    Lambda,
    Comprehension,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BindingKind {
    /// A function or class name. PyCharm does not report a nested function shadowing a
    /// method of its enclosing class, so class-body definitions are not outer bindings.
    Definition,
    Value,
    Parameter,
}

struct Binding {
    name: String,
    start: usize,
    end: usize,
    statement: (usize, usize),
    kind: BindingKind,
    candidate: bool,
}

struct Scope {
    kind: ScopeKind,
    parent: Option<usize>,
    bindings: Vec<Binding>,
    globals: Vec<String>,
    nonlocals: Vec<String>,
}

struct Scopes {
    scopes: Vec<Scope>,
}

impl Scopes {
    fn new() -> Self {
        Self {
            scopes: vec![Scope {
                kind: ScopeKind::Module,
                parent: None,
                bindings: Vec::new(),
                globals: Vec::new(),
                nonlocals: Vec::new(),
            }],
        }
    }

    fn push(&mut self, kind: ScopeKind, parent: usize) -> usize {
        let id = self.scopes.len();
        self.scopes.push(Scope {
            kind,
            parent: Some(parent),
            bindings: Vec::new(),
            globals: Vec::new(),
            nonlocals: Vec::new(),
        });
        id
    }

    fn bind(&mut self, scope: usize, name_node: Node, text: &str, kind: BindingKind, report: bool) {
        let name = text_of(name_node, text);
        if name.is_empty() {
            return;
        }
        let scope_kind = self.scopes[scope].kind;
        let named = match kind {
            BindingKind::Parameter => name.as_str() != "self" && !name.starts_with('_'),
            BindingKind::Definition | BindingKind::Value => name != "_",
        };
        let candidate = report && named && !matches!(scope_kind, ScopeKind::Class | ScopeKind::Comprehension);
        let statement = enclosing_statement(name_node);
        self.scopes[scope].bindings.push(Binding {
            name,
            start: name_node.start_byte(),
            end: name_node.end_byte(),
            statement: (statement.start_byte(), statement.end_byte()),
            kind,
            candidate,
        });
    }

    fn add_parameters(&mut self, params: Node, scope: usize, text: &str) {
        for param in child_nodes(params) {
            let mut names = Vec::new();
            match param.kind() {
                "identifier" => names.push(param),
                "typed_parameter" => {
                    if let Some(first) = param.named_child(0) {
                        match first.kind() {
                            "identifier" | "keyword_identifier" => names.push(first),
                            "list_splat_pattern" | "dictionary_splat_pattern" => {
                                if let Some(name) = first.named_child(0).filter(|n| is_name_node(*n)) {
                                    names.push(name);
                                }
                            }
                            _ => {}
                        }
                    }
                }
                "default_parameter" => {
                    if let Some(name) = param.child_by_field_name("name") {
                        if is_name_node(name) {
                            names.push(name);
                        } else if name.kind() == "tuple_pattern" {
                            collect_target_identifiers(name, &mut names);
                        }
                    }
                }
                "typed_default_parameter" => {
                    if let Some(name) = param.child_by_field_name("name").filter(|n| is_name_node(*n)) {
                        names.push(name);
                    }
                }
                "list_splat_pattern" | "dictionary_splat_pattern" => {
                    if let Some(name) = param.named_child(0).filter(|n| is_name_node(*n)) {
                        names.push(name);
                    }
                }
                "tuple_pattern" => collect_target_identifiers(param, &mut names),
                _ => {}
            }
            for name in names {
                self.bind(scope, name, text, BindingKind::Parameter, true);
            }
        }
    }

    /// Each scope's bindings keyed by name. A class scope resolves any non-definition binding
    /// of a name, whichever binding appears first.
    fn binding_indexes(&self) -> Vec<HashMap<&str, BindingKind>> {
        self.scopes
            .iter()
            .map(|scope| {
                let mut index: HashMap<&str, BindingKind> = HashMap::with_capacity(scope.bindings.len());
                for binding in &scope.bindings {
                    index
                        .entry(binding.name.as_str())
                        .and_modify(|kind| {
                            if *kind == BindingKind::Definition && binding.kind != BindingKind::Definition {
                                *kind = binding.kind;
                            }
                        })
                        .or_insert(binding.kind);
                }
                index
            })
            .collect()
    }
}

fn is_name_node(node: Node) -> bool {
    matches!(node.kind(), "identifier" | "keyword_identifier")
}

struct NamedChildren<'tree> {
    cursor: tree_sitter::TreeCursor<'tree>,
    done: bool,
}

impl<'tree> Iterator for NamedChildren<'tree> {
    type Item = Node<'tree>;

    fn next(&mut self) -> Option<Node<'tree>> {
        if self.done {
            return None;
        }
        while !self.cursor.node().is_named() {
            if !self.cursor.goto_next_sibling() {
                self.done = true;
                return None;
            }
        }
        let node = self.cursor.node();
        if !self.cursor.goto_next_sibling() {
            self.done = true;
        }
        Some(node)
    }
}

fn child_nodes(node: Node<'_>) -> NamedChildren<'_> {
    let mut cursor = node.walk();
    let done = !cursor.goto_first_child();
    NamedChildren { cursor, done }
}

/// The outermost node before the enclosing block: the statement a warning is attached to.
fn enclosing_statement(mut node: Node) -> Node {
    while let Some(parent) = node.parent() {
        if matches!(parent.kind(), "module" | "block") {
            break;
        }
        node = parent;
    }
    node
}

fn collect_shadowings(tree: &Tree, text: &str, idx: &LineIndex) -> Vec<PythonShadowing> {
    let mut scopes = Scopes::new();
    walk(tree.root_node(), 0, text, &mut scopes);
    let binding_indexes = scopes.binding_indexes();
    let mut found = Vec::new();
    for scope in &scopes.scopes {
        if matches!(scope.kind, ScopeKind::Class | ScopeKind::Comprehension) {
            continue;
        }
        for binding in &scope.bindings {
            if !binding.candidate {
                continue;
            }
            let declared =
                scope.globals.iter().any(|n| n == &binding.name) || scope.nonlocals.iter().any(|n| n == &binding.name);
            if declared || !shadows_outer(&scopes.scopes, &binding_indexes, scope.parent, &binding.name) {
                continue;
            }
            found.push((
                binding.start,
                PythonShadowing {
                    name: binding.name.clone(),
                    selection: idx.range(binding.start, binding.end),
                    statement: idx.range(binding.statement.0, binding.statement.1),
                },
            ));
        }
    }
    found.sort_by_key(|(start, _)| *start);
    found.into_iter().map(|(_, shadowing)| shadowing).collect()
}

fn shadows_outer(
    scopes: &[Scope],
    binding_indexes: &[HashMap<&str, BindingKind>],
    mut scope: Option<usize>,
    name: &str,
) -> bool {
    while let Some(id) = scope {
        let current = &scopes[id];
        match current.kind {
            // PyCharm resolves a name to the comprehension's own variable and stops there.
            ScopeKind::Comprehension => {
                if binding_indexes[id].contains_key(name) {
                    return false;
                }
            }
            ScopeKind::Class => {
                if binding_indexes[id].get(name).is_some_and(|kind| *kind != BindingKind::Definition) {
                    return true;
                }
            }
            ScopeKind::Module | ScopeKind::Function | ScopeKind::Lambda => {
                if binding_indexes[id].contains_key(name) {
                    return true;
                }
            }
        }
        scope = current.parent;
    }
    false
}

/// The nearest enclosing scope that owns a walrus target (skipping comprehension scopes).
fn outer_binding_scope(scopes: &Scopes, mut scope: usize) -> usize {
    while scopes.scopes[scope].kind == ScopeKind::Comprehension {
        match scopes.scopes[scope].parent {
            Some(parent) => scope = parent,
            None => break,
        }
    }
    scope
}

fn walk(node: Node, scope: usize, text: &str, scopes: &mut Scopes) {
    match node.kind() {
        "function_definition" => {
            if let Some(name) = node.child_by_field_name("name") {
                scopes.bind(scope, name, text, BindingKind::Definition, true);
            }
            let body = node.child_by_field_name("body");
            let params = node.child_by_field_name("parameters");
            let inner = scopes.push(ScopeKind::Function, scope);
            if let Some(params) = params {
                scopes.add_parameters(params, inner, text);
            }
            for child in child_nodes(node) {
                let is_body = body.is_some_and(|b| same_span(b, child));
                if is_body {
                    walk(child, inner, text, scopes);
                } else {
                    // Parameter defaults and annotations evaluate in the enclosing scope.
                    walk(child, scope, text, scopes);
                }
            }
            return;
        }
        "class_definition" => {
            if let Some(name) = node.child_by_field_name("name") {
                scopes.bind(scope, name, text, BindingKind::Definition, true);
            }
            let body = node.child_by_field_name("body");
            let inner = scopes.push(ScopeKind::Class, scope);
            for child in child_nodes(node) {
                if body.is_some_and(|b| same_span(b, child)) {
                    walk(child, inner, text, scopes);
                } else {
                    walk(child, scope, text, scopes);
                }
            }
            return;
        }
        "lambda" => {
            let body = node.child_by_field_name("body");
            let params = node.child_by_field_name("parameters");
            let inner = scopes.push(ScopeKind::Lambda, scope);
            if let Some(params) = params {
                scopes.add_parameters(params, inner, text);
            }
            for child in child_nodes(node) {
                if body.is_some_and(|b| same_span(b, child)) {
                    walk(child, inner, text, scopes);
                } else {
                    walk(child, scope, text, scopes);
                }
            }
            return;
        }
        "list_comprehension" | "set_comprehension" | "dictionary_comprehension" | "generator_expression" => {
            let inner = scopes.push(ScopeKind::Comprehension, scope);
            for child in child_nodes(node) {
                walk(child, inner, text, scopes);
            }
            return;
        }
        "for_in_clause" => {
            if let Some(left) = node.child_by_field_name("left") {
                add_target_bindings(scopes, scope, left, text, false);
            }
            for child in child_nodes(node) {
                walk(child, scope, text, scopes);
            }
            return;
        }
        "for_statement" => {
            if let Some(left) = node.child_by_field_name("left") {
                add_target_bindings(scopes, scope, left, text, true);
            }
            for child in child_nodes(node) {
                walk(child, scope, text, scopes);
            }
            return;
        }
        "assignment" | "augmented_assignment" => {
            if let Some(left) = node.child_by_field_name("left") {
                add_target_bindings(scopes, scope, left, text, true);
            }
            for child in child_nodes(node) {
                walk(child, scope, text, scopes);
            }
            return;
        }
        "named_expression" => {
            if let Some(name) = node.child_by_field_name("name") {
                let target = outer_binding_scope(scopes, scope);
                scopes.bind(target, name, text, BindingKind::Value, true);
            }
            for child in child_nodes(node) {
                walk(child, scope, text, scopes);
            }
            return;
        }
        "with_item" => {
            if let Some(value) = node.child_by_field_name("value") {
                add_with_targets(value, scope, text, scopes);
            }
            for child in child_nodes(node) {
                walk(child, scope, text, scopes);
            }
            return;
        }
        "except_clause" => {
            // `except b as e` parses as an `as_pattern` in the `value` field.
            if let Some(value) = node.child_by_field_name("value") {
                add_with_targets(value, scope, text, scopes);
            }
            if let Some(alias) = node.child_by_field_name("alias") {
                add_target_bindings(scopes, scope, alias, text, true);
            }
            for child in child_nodes(node) {
                walk(child, scope, text, scopes);
            }
            return;
        }
        "import_statement" | "import_from_statement" | "future_import_statement" => {
            add_import_bindings(scopes, scope, node, text);
            return;
        }
        "global_statement" => {
            let names: Vec<String> = child_nodes(node).filter(|n| is_name_node(*n)).map(|n| text_of(n, text)).collect();
            scopes.scopes[scope].globals.extend(names);
            return;
        }
        "nonlocal_statement" => {
            let names: Vec<String> = child_nodes(node).filter(|n| is_name_node(*n)).map(|n| text_of(n, text)).collect();
            scopes.scopes[scope].nonlocals.extend(names);
            return;
        }
        "case_clause" => {
            let mut captures = Vec::new();
            for child in child_nodes(node) {
                if child.kind() == "case_pattern" {
                    match_captures(child, &mut captures);
                }
            }
            for capture in captures {
                scopes.bind(scope, capture, text, BindingKind::Value, true);
            }
            for child in child_nodes(node) {
                walk(child, scope, text, scopes);
            }
            return;
        }
        _ => {}
    }
    for child in child_nodes(node) {
        walk(child, scope, text, scopes);
    }
}

fn same_span(a: Node, b: Node) -> bool {
    a.start_byte() == b.start_byte() && a.end_byte() == b.end_byte()
}

fn add_target_bindings(scopes: &mut Scopes, scope: usize, target: Node, text: &str, report: bool) {
    let mut names = Vec::new();
    collect_target_identifiers(target, &mut names);
    for name in names {
        scopes.bind(scope, name, text, BindingKind::Value, report);
    }
}

fn collect_target_identifiers<'a>(node: Node<'a>, out: &mut Vec<Node<'a>>) {
    match node.kind() {
        "identifier" | "keyword_identifier" => out.push(node),
        "pattern_list"
        | "tuple_pattern"
        | "list_pattern"
        | "expression_list"
        | "tuple"
        | "list"
        | "parenthesized_expression"
        | "as_pattern_target"
        | "pattern" => {
            for child in child_nodes(node) {
                collect_target_identifiers(child, out);
            }
        }
        "list_splat_pattern" | "list_splat" | "dictionary_splat_pattern" => {
            if let Some(child) = node.named_child(0) {
                collect_target_identifiers(child, out);
            }
        }
        _ => {}
    }
}

fn add_with_targets(node: Node, scope: usize, text: &str, scopes: &mut Scopes) {
    match node.kind() {
        "as_pattern" => {
            if let Some(alias) = node.child_by_field_name("alias") {
                add_target_bindings(scopes, scope, alias, text, true);
            }
            if let Some(inner) = node.named_child(0) {
                add_with_targets(inner, scope, text, scopes);
            }
        }
        "parenthesized_expression" | "tuple" | "expression_list" | "list" | "pattern_list" => {
            for child in child_nodes(node) {
                add_with_targets(child, scope, text, scopes);
            }
        }
        _ => {}
    }
}

fn add_import_bindings(scopes: &mut Scopes, scope: usize, node: Node, text: &str) {
    let mut names = Vec::new();
    let mut cursor = node.walk();
    for child in node.children_by_field_name("name", &mut cursor) {
        match child.kind() {
            "aliased_import" => {
                if let Some(alias) = child.child_by_field_name("alias") {
                    names.push(alias);
                }
            }
            "dotted_name" => {
                if let Some(first) = child.named_child(0).filter(|n| is_name_node(*n)) {
                    names.push(first);
                }
            }
            _ if is_name_node(child) => names.push(child),
            _ => {}
        }
    }
    for name in names {
        scopes.bind(scope, name, text, BindingKind::Value, false);
    }
}

/// The identifiers a match pattern binds; class names, keyword names and literal keys are not captures.
fn match_captures<'a>(node: Node<'a>, out: &mut Vec<Node<'a>>) {
    match node.kind() {
        "case_pattern" => {
            for child in child_nodes(node) {
                match_captures(child, out);
            }
        }
        "as_pattern" => {
            for child in child_nodes(node) {
                if is_name_node(child) {
                    out.push(child);
                } else {
                    match_captures(child, out);
                }
            }
        }
        "keyword_pattern" => {
            for child in child_nodes(node).skip(1) {
                match_captures(child, out);
            }
        }
        "class_pattern" => {
            for child in child_nodes(node).skip(1) {
                match_captures(child, out);
            }
        }
        "dict_pattern" => {
            let mut cursor = node.walk();
            let values: Vec<Node> = node.children_by_field_name("value", &mut cursor).collect();
            for value in values {
                match_captures(value, out);
            }
            for child in child_nodes(node) {
                if child.kind() == "splat_pattern" {
                    match_captures(child, out);
                }
            }
        }
        "splat_pattern" => {
            if let Some(name) = node.named_child(0).filter(|n| is_name_node(*n)) {
                out.push(name);
            }
        }
        "list_pattern" | "tuple_pattern" | "union_pattern" => {
            for child in child_nodes(node) {
                match_captures(child, out);
            }
        }
        "dotted_name" => {
            if let Some(first) = node.named_child(0).filter(|n| is_name_node(*n))
                && node.named_child(1).is_none()
            {
                out.push(first);
            }
        }
        "identifier" | "keyword_identifier" => out.push(node),
        _ => {}
    }
}

/// The decorators written on a definition, without the `@` or the call arguments.
fn decorators_of(definition: Node, text: &str) -> Vec<String> {
    let Some(parent) = definition.parent() else { return Vec::new() };
    if parent.kind() != "decorated_definition" {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut cursor = parent.walk();
    for decorator in parent.named_children(&mut cursor) {
        if decorator.kind() != "decorator" {
            continue;
        }
        let Some(inner) = decorator.named_child(0) else { continue };
        let target =
            if inner.kind() == "call" { inner.child_by_field_name("function").unwrap_or(inner) } else { inner };
        let name = text_of(target, text).trim().to_owned();
        if !name.is_empty() {
            out.push(name);
        }
    }
    out
}

/// The last segment of a dotted name (`typing.override` -> `override`).
fn last_segment(name: &str) -> &str {
    name.rsplit('.').next().unwrap_or(name)
}

fn text_of(node: Node, text: &str) -> String {
    text.get(node.byte_range()).unwrap_or_default().to_owned()
}

/// The module-level `from ... import ...` bindings, so `override` can be told apart from a
/// same-named decorator of another library.
struct ImportBindings {
    /// (local name, module, exported name)
    bindings: Vec<(String, String, String)>,
}

impl ImportBindings {
    fn collect_bindings(node: Node<'_>, text: &str, bindings: &mut Vec<(String, String, String)>) {
        let Some(module) = node.child_by_field_name("module_name") else { return };
        let module = text_of(module, text);
        let mut names = node.walk();
        for name in node.children_by_field_name("name", &mut names) {
            let (local, exported) = match name.kind() {
                "aliased_import" => (
                    name.child_by_field_name("alias").map(|n| text_of(n, text)),
                    name.child_by_field_name("name").map(|n| text_of(n, text)),
                ),
                _ => {
                    let written = text_of(name, text);
                    (Some(written.clone()), Some(written))
                }
            };
            if let (Some(local), Some(exported)) = (local, exported) {
                bindings.push((local, module.clone(), exported));
            }
        }
    }

    /// Whether `decorator` names `override` from `typing` / `typing_extensions`.
    fn is_typing_override(&self, decorator: &str) -> bool {
        const MODULES: [&str; 2] = ["typing", "typing_extensions"];
        let segments: Vec<&str> = decorator.split('.').filter(|s| !s.is_empty()).collect();
        match segments.as_slice() {
            // `@typing.override`, or `@t.override` after `import typing as t`.
            [prefix, "override"] => {
                MODULES.contains(prefix)
                    || self
                        .bindings
                        .iter()
                        .find(|(local, _, _)| local == prefix)
                        .is_some_and(|(_, module, _)| MODULES.contains(&module.as_str()))
            }
            // `@override`, or `@ov` after `from typing import override as ov`.
            [local] => match self.bindings.iter().find(|(bound, _, _)| bound == local) {
                Some((_, module, exported)) => exported == "override" && MODULES.contains(&module.as_str()),
                // Nothing contradicts a bare `@override`: the usual `from typing import *`.
                None => *local == "override",
            },
            _ => false,
        }
    }
}

/// Depth-first pre-order traversal of `cursor`'s node and its descendants. The visited nodes
/// keep the cursor's tree lifetime, so `f` may collect them.
fn visit<'tree>(cursor: &mut tree_sitter::TreeCursor<'tree>, f: &mut impl FnMut(Node<'tree>)) {
    loop {
        f(cursor.node());
        if cursor.goto_first_child() {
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

/// Depth-first pre-order traversal of `cursor`'s node and its descendants, stopping at the
/// first node `f` returns `true` for. Returns whether it stopped.
fn visit_until(cursor: &mut tree_sitter::TreeCursor, f: &mut impl FnMut(Node) -> bool) -> bool {
    loop {
        if f(cursor.node()) {
            return true;
        }
        if cursor.goto_first_child() {
            continue;
        }
        loop {
            if cursor.goto_next_sibling() {
                break;
            }
            if !cursor.goto_parent() {
                return false;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    static SYNTAX: std::sync::OnceLock<Syntax> = std::sync::OnceLock::new();

    fn facts(src: &str) -> PythonFacts {
        SYNTAX.get_or_init(Syntax::new).python_facts(&LanguageId::new("python"), src)
    }

    fn method<'a>(facts: &'a PythonFacts, class: &str, method: &str) -> &'a PythonMethodFacts {
        facts
            .classes
            .iter()
            .find(|c| c.name == class)
            .and_then(|c| c.methods.iter().find(|m| m.name == method))
            .expect("method not found")
    }

    #[test]
    fn classes_carry_bases_and_methods() {
        let f = facts(
            "class Base(ABC):\n    pass\n\nclass Child(Base, pkg.Mixin):\n    def run(self, x=1):\n        pass\n",
        );
        assert_eq!(f.classes.len(), 2);
        assert_eq!(f.classes[0].name, "Base");
        assert_eq!(f.classes[0].bases, ["ABC"]);
        assert_eq!(f.classes[1].bases, ["Base", "Mixin"]);
        assert_eq!(f.classes[1].methods.len(), 1);
        assert_eq!(f.classes[1].selection.start.line, 3);
        assert_eq!(f.classes[1].selection.start.col, 6);
    }

    #[test]
    fn attributes_are_what_methods_assign_on_their_receiver() {
        let f = facts(
            "class C:\n    level = 1\n\n    def __init__(self, other):\n        self.a, self.b = 1, 2\n        self.a = 3\n        self.c: int = 0\n        other.d = 1\n        self.e.f = 1\n        if other:\n            self.g = self.h = 1\n        print(self.i)\n\n    @classmethod\n    def make(cls: type):\n        cls.j = 1\n\n    @staticmethod\n    def none():\n        pass\n",
        );
        assert_eq!(f.classes[0].attributes, ["a", "b", "c", "g", "h", "j"]);
    }

    #[test]
    fn parameters_are_names_in_order_and_none_for_splats() {
        let f = facts(
            "class C:\n    def a(self, x: int, y=2):\n        pass\n\n    def b(self, *args):\n        pass\n\n    def c(self, *, x):\n        pass\n",
        );
        assert_eq!(
            method(&f, "C", "a").params.as_deref(),
            Some(["self".to_string(), "x".to_string(), "y".to_string()].as_slice())
        );
        assert_eq!(method(&f, "C", "b").params, None);
        assert_eq!(method(&f, "C", "c").params, None);
    }

    #[test]
    fn body_shapes_are_classified() {
        let f = facts(
            "class C:\n    def noop(self):\n        pass\n\n    def dots(self):\n        ...\n\n    def doc(self):\n        \"\"\"text\"\"\"\n\n    def forward(self, x):\n        return super().run(x)\n\n    def call(self):\n        super().run()\n\n    def other(self):\n        return 1\n",
        );
        assert_eq!(method(&f, "C", "noop").body, MethodBody::Empty);
        assert_eq!(method(&f, "C", "dots").body, MethodBody::Empty);
        assert_eq!(method(&f, "C", "doc").body, MethodBody::Empty);
        assert_eq!(
            method(&f, "C", "forward").body,
            MethodBody::SuperCall { returns: true, target: "run".into(), args: vec!["x".into()] }
        );
        assert_eq!(
            method(&f, "C", "call").body,
            MethodBody::SuperCall { returns: false, target: "run".into(), args: vec![] }
        );
        assert_eq!(method(&f, "C", "other").body, MethodBody::Other);
    }

    #[test]
    fn decorators_are_their_names_and_semantics() {
        let f = facts(
            "from abc import abstractmethod\nfrom typing import override\n\nclass C:\n    @abstractmethod\n    def a(self):\n        pass\n\n    @override\n    def b(self):\n        pass\n\n    @functools.cache\n    def c(self):\n        pass\n",
        );
        assert!(method(&f, "C", "a").abstract_method);
        assert!(!method(&f, "C", "a").override_decorated);
        assert!(method(&f, "C", "b").override_decorated);
        assert!(!method(&f, "C", "c").override_decorated);
    }

    #[test]
    fn override_of_another_library_is_not_typing_override() {
        let f = facts("from mylib import override\n\nclass C:\n    @override\n    def a(self):\n        pass\n");
        assert!(!method(&f, "C", "a").override_decorated);
    }

    #[test]
    fn aliased_override_and_qualified_forms_are_recognised() {
        let f = facts(
            "from typing import override as ov\n\nclass C:\n    @ov\n    def a(self):\n        pass\n\nclass D:\n    @typing_extensions.override\n    def b(self):\n        pass\n",
        );
        assert!(method(&f, "C", "a").override_decorated);
        assert!(method(&f, "D", "b").override_decorated);
    }

    #[test]
    fn nested_classes_and_other_languages() {
        let f = facts("class Outer:\n    class Inner:\n        def m(self):\n            pass\n");
        let names: Vec<&str> = f.classes.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["Outer", "Inner"]);
        let other = SYNTAX.get_or_init(Syntax::new).python_facts(&LanguageId::new("rust"), "class C {}");
        assert_eq!(other.classes.len(), 0);
    }

    fn covered(f: &PythonFacts) -> Vec<(Vec<&str>, u32, u32)> {
        f.suppressions
            .iter()
            .map(|s| (s.ids.iter().map(String::as_str).collect(), s.range.start.line, s.range.end.line))
            .collect()
    }

    #[test]
    fn noinspection_covers_the_statement_below() {
        let f = facts(
            "class C:\n    # noinspection PyAbstractClass, PyOverrideDecorator\n    # another comment\n    @dec\n    def m(self):\n        pass\n\n    def n(self):  # noinspection PyAbstractClass\n        x = 1\n        # noinspection ALL\n        y = (1,\n             2)\n",
        );
        assert_eq!(covered(&f), [(vec!["PyAbstractClass", "PyOverrideDecorator"], 3, 5), (vec!["ALL"], 10, 11)]);
        assert_eq!(method(&f, "C", "m").definition_line, 3);
        assert_eq!(method(&f, "C", "n").definition_line, 7);
        assert_eq!(f.classes[0].definition_line, 0);
    }

    #[test]
    fn noinspection_in_the_file_header_covers_the_file() {
        let f = facts("#!/usr/bin/env python\n# noinspection PyAbstractClass\n\nclass C:\n    pass\n");
        assert_eq!(covered(&f), [(vec!["PyAbstractClass"], 0, 5)]);
        // Right above the first statement it is that statement's.
        let f = facts("# noinspection PyAbstractClass\nclass C:\n    pass\n\nclass D:\n    pass\n");
        assert_eq!(covered(&f), [(vec!["PyAbstractClass"], 1, 2)]);
        // Followed by a blank line further down, it covers nothing.
        let f = facts("x = 1\n# noinspection PyAbstractClass\n\nclass C:\n    pass\n");
        assert!(covered(&f).is_empty());
        let f = facts("# noinspection\nclass C:\n    pass\n# noinspectionX A\nclass D:\n    pass\n");
        assert!(covered(&f).is_empty());
    }

    #[test]
    fn noinspection_does_not_cross_a_block_boundary() {
        let f = facts("def wrapper():\n    pass\n    # noinspection ALL\nclass Other:\n    pass\n");
        assert!(covered(&f).is_empty());
        let f = facts("values = [\n    # noinspection ALL\n    1,\n]\n");
        assert!(covered(&f).is_empty());
    }

    #[test]
    fn decorated_classes_start_at_their_decorator() {
        let f = facts("@dataclass\nclass C:\n    x: int\n");
        assert_eq!(f.classes[0].definition_line, 0);
    }

    #[test]
    fn unused_receiver_is_the_parameter_make_static_deletes() {
        let src = "class C:\n    def helper(self, x):\n        return x * 2\n\n    def only(self):\n        print(1)\n\n    def typed(self: 'C',) -> int:\n        return 1\n\n    def uses(self):\n        return self.x\n\n    def nested(self):\n        return lambda: self\n\n    def sup(self):\n        return super().sup()\n\n    def stub(self):\n        raise NotImplementedError\n\n    def empty(self):\n        \"\"\"Doc.\"\"\"\n\n    @property\n    def prop(self):\n        return 1\n\n    def __repr__(self):\n        return 'C'\n\n    def positional(self, /, x):\n        return x\n";
        let f = facts(src);
        let deleted = |name: &str| {
            method(&f, "C", name).unused_receiver.map(|r| {
                let line = src.lines().nth(r.start.line as usize).unwrap();
                line[r.start.col as usize..r.end.col as usize].to_string()
            })
        };
        assert_eq!(deleted("helper").as_deref(), Some("self, "));
        assert_eq!(deleted("only").as_deref(), Some("self"));
        assert_eq!(deleted("typed").as_deref(), Some("self: 'C',"));
        for name in ["uses", "nested", "sup", "stub", "empty", "prop", "__repr__", "positional"] {
            assert_eq!(deleted(name), None, "{name}");
        }
    }

    #[test]
    fn imports_after_a_class_still_resolve_its_decorators() {
        let f = facts("class C:\n    @ov\n    def a(self):\n        pass\n\nfrom typing import override as ov\n");
        assert!(method(&f, "C", "a").override_decorated);
        let f = facts("class C:\n    @override\n    def a(self):\n        pass\n\nfrom mylib import override\n");
        assert!(!method(&f, "C", "a").override_decorated);
    }

    #[test]
    fn unused_receiver_stops_at_the_first_use() {
        let filler = "        y += 1\n".repeat(100);
        let mut src = String::from("class C:\n    def first(self):\n        self.a = 1\n");
        src.push_str(&filler);
        src.push_str("\n    def late(self):\n");
        src.push_str(&filler);
        src.push_str("        return super().late()\n\n    def class_late(self):\n");
        src.push_str(&filler);
        src.push_str("        return __class__\n\n    def unused(self):\n");
        src.push_str(&filler);
        src.push_str("        return 2\n");
        let f = facts(&src);
        assert_eq!(method(&f, "C", "first").unused_receiver, None);
        assert_eq!(method(&f, "C", "late").unused_receiver, None);
        assert_eq!(method(&f, "C", "class_late").unused_receiver, None);
        assert!(method(&f, "C", "unused").unused_receiver.is_some());
    }

    fn shadowed(f: &PythonFacts) -> Vec<(String, u32, u32)> {
        f.shadowings.iter().map(|s| (s.name.clone(), s.selection.start.line, s.selection.start.col)).collect()
    }

    fn names_by_line(f: &PythonFacts) -> Vec<(String, u32)> {
        f.shadowings.iter().map(|s| (s.name.clone(), s.selection.start.line)).collect()
    }

    #[test]
    fn py_charm_function_shadowing() {
        let f = facts(
            "global_foo = 1\n\ndef test_outer_function():\n    foo = 1\n    def bar():\n        foo, bar = 1, 2\n    def baz(foo, bar, baz):\n        pass\n    def nested():\n        def baz(foo):\n            bar = 1\n",
        );
        assert_eq!(
            shadowed(&f),
            [
                ("foo".to_string(), 5, 8),
                ("bar".to_string(), 5, 13),
                ("foo".to_string(), 6, 12),
                ("bar".to_string(), 6, 17),
                ("baz".to_string(), 6, 22),
                ("baz".to_string(), 9, 12),
                ("foo".to_string(), 9, 16),
                ("bar".to_string(), 10, 12),
            ]
        );
    }

    #[test]
    fn py_charm_class_shadowing() {
        let f = facts(
            "def test_outer_class():\n    baz = 1\n    quux = 2\n    spam = 3\n    class C(object):\n        def foo(self):\n            def foo():\n                def bar():\n                    class C:\n                        def baz(self):\n                            pass\n            def bar():\n                pass\n\n            baz = 2\n\n        def spam(self):\n            pass\n\n        quux = 1\n",
        );
        assert_eq!(shadowed(&f), [("bar".to_string(), 7, 20), ("C".to_string(), 8, 26), ("baz".to_string(), 14, 12)]);
    }

    #[test]
    fn py_charm_globals_and_underscores() {
        let f = facts(
            "global_foo = 1\n\ndef test_outer_global():\n    global global_foo\n    global_foo = 2\n\ndef test_outer_single_underscore():\n    _ = \"abc\"\n    def foo():\n        _ = \"def\"\n\ndef test_outer_underscore_prefixed():\n    _a = \"abc\"\n    def foo():\n        _a = \"def\"\n\ndef test_outer_underscore_prefixed_parameter():\n    def foo(_a):\n        def bar(_a):\n            print(_a)\n        print(_a)\n",
        );
        assert_eq!(shadowed(&f), [("_a".to_string(), 14, 8)]);
    }

    #[test]
    fn py_charm_comprehensions_are_own_scope() {
        let f = facts(
            "def test_outer_comprehensions():\n    print(x for x in range(10))\n    print([y for y in range(10)])\n    def f(x, y):\n        pass\n",
        );
        assert!(f.shadowings.is_empty());
    }

    #[test]
    fn comprehension_own_variable_hides_outer_bindings() {
        let f = facts("value = 1\ndef f():\n    print([(lambda value: value) for value in range(3)])\n");
        assert!(f.shadowings.is_empty());
    }

    #[test]
    fn class_scope_shadows_on_any_value_binding_of_the_name() {
        let f = facts(
            "def outer():\n    class DefThenValue:\n        def value(self):\n            pass\n        value = 1\n        def m(self):\n            value = 2\n\nclass ValueThenDef:\n    value = 1\n    def value(self):\n        pass\n    def m(self):\n        value = 2\n\nclass DefOnly:\n    def value(self):\n        pass\n    def m(self):\n        value = 2\n",
        );
        assert_eq!(shadowed(&f), [("value".to_string(), 6, 12), ("value".to_string(), 13, 8)]);
    }

    #[test]
    fn binding_forms_are_shadowing_sources() {
        let f = facts(
            "import os\nfrom sys import path as sys_path\n\nouter = 0\npattern_value = 0\nloop_value = 0\nctx = 0\nerror = 0\nmatch_value = 0\n\ndef target():\n    os = 1\n    sys_path = 2\n    outer = 3\n    pattern_value, other = 4, 5\n    for loop_value in range(3):\n        pass\n    with open(\"x\") as ctx:\n        pass\n    try:\n        pass\n    except Exception as error:\n        pass\n    if (match_value := 6):\n        pass\n    match 1:\n        case [match_value, nested_match]:\n            pass\n",
        );
        assert_eq!(
            names_by_line(&f),
            [
                ("os".to_string(), 11),
                ("sys_path".to_string(), 12),
                ("outer".to_string(), 13),
                ("pattern_value".to_string(), 14),
                ("loop_value".to_string(), 15),
                ("ctx".to_string(), 17),
                ("error".to_string(), 21),
                ("match_value".to_string(), 23),
                ("match_value".to_string(), 26),
            ]
        );
    }

    #[test]
    fn shadowing_keeps_the_statement_span_for_noinspection() {
        let f = facts(
            "# noinspection PyShadowingNames\ndef outer():\n    value = 1\n\n    # noinspection PyShadowingNames\n    def inner(value):\n        pass\n",
        );
        assert_eq!(f.shadowings.len(), 1);
        let shadowing = &f.shadowings[0];
        assert_eq!(
            (shadowing.name.as_str(), shadowing.selection.start.line, shadowing.selection.start.col),
            ("value", 5, 14)
        );
        assert_eq!((shadowing.statement.start.line, shadowing.statement.start.col), (5, 4));
    }
}

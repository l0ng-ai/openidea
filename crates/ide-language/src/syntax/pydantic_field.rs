//! Tree-sitter Python helpers for recognizing Pydantic `Field(<positional_default>, ...)`
//! declarations and locating call targets from `basedpyright` / `pyright` diagnostics.
//!
//! Under PEP 681 (`@dataclass_transform`), static type checkers only recognize `default=`
//! passed by keyword in field specifiers, so Pydantic v1/v2 fields like
//! `output: Any = Field(None, description="...")` trigger `reportCallIssue` missing-argument
//! errors even though Pydantic accepts the first positional argument as the default value
//! (except `...`, `Ellipsis`, `PydanticUndefined`, and `Undefined`).

use super::{MAX_PARSE_BYTES, parse};
use std::collections::HashSet;
use std::sync::OnceLock;
use tree_sitter::{Language, Node, Tree};

fn python_language() -> &'static Language {
    static LANG: OnceLock<Language> = OnceLock::new();
    LANG.get_or_init(|| tree_sitter_python::LANGUAGE.into())
}

/// The callee identifier of a Python call expression at a diagnostic range.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PythonCallTarget {
    /// Rightmost identifier name (`ToolResult` for `ToolResult(...)`, `mod.ToolResult(...)`,
    /// or `Box[int](...)`).
    pub name: String,
    /// Full callee expression without generic subscripts (e.g. `ToolResult` or `mod.ToolResult`).
    pub expr: String,
    /// 0-based line of `name` (for `textDocument/definition`).
    pub ident_line: u32,
    /// UTF-8 byte column of `name` within `ident_line`.
    pub ident_byte_col: usize,
    /// Scope key for batch deduplication: `0` when the root identifier is not locally shadowed
    /// in any enclosing function/class, else the start byte of the nearest shadowing scope.
    pub scope_byte: usize,
}

/// One base class referenced in a `class Foo(Base, ...):` header.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PydanticBaseRef {
    /// Rightmost identifier name (e.g. `BaseModel`, `BaseResult`).
    pub name: String,
    /// Full base expression without generic subscripts (e.g. `pydantic.BaseModel`, `BaseResult`).
    pub expr: String,
    /// 0-based line of the rightmost identifier (for `textDocument/definition`).
    pub ident_line: u32,
    /// UTF-8 byte column of the rightmost identifier within `ident_line`.
    pub ident_byte_col: usize,
    /// True when imports in the same module already confirm this base is a Pydantic model base
    /// (`pydantic.BaseModel`, `pydantic.v1.BaseModel`, `pydantic_settings.BaseSettings`, etc.).
    pub is_pydantic_base: bool,
}

/// A field declared in a Python class body.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PydanticFieldDecl {
    /// Parameter name(s) that correspond to this field in `__init__` (the field's attribute name,
    /// plus its string-literal `alias` when specified in `Field(...)`).
    pub param_names: Vec<String>,
    /// True when this field's default is passed as the first positional argument to Pydantic
    /// `Field(...)` and that argument is not `...`, `Ellipsis`, `PydanticUndefined`, `Undefined`,
    /// or a starred unpack.
    pub has_positional_field_default: bool,
}

/// Facts extracted from one Python `class` definition.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PydanticClassInfo {
    pub name: String,
    /// 0-based line of the first decorator, or `class_line` when undecorated.
    pub decl_start_line: u32,
    /// 0-based line of the `class` keyword.
    pub class_line: u32,
    /// True when declared directly at module scope (not nested inside a function or class).
    pub is_top_level: bool,
    pub bases: Vec<PydanticBaseRef>,
    /// True when the class directly defines `def __init__` (which replaces Pydantic's
    /// synthesized `__init__`).
    pub has_custom_init: bool,
    /// Fields declared directly in this class body (including required declarations so
    /// subclass overrides of parent fields are tracked accurately).
    pub fields: Vec<PydanticFieldDecl>,
}

/// Parsed Python module for Pydantic `Field(...)` positional-default analysis.
#[derive(Clone, Debug, Default)]
pub struct PydanticModule {
    classes: Vec<PydanticClassInfo>,
}

impl PydanticModule {
    /// Finds the class whose header (or decorators) covers 0-based `line`.
    pub fn class_at_line(&self, line: u32) -> Option<&PydanticClassInfo> {
        self.classes
            .iter()
            .find(|c| c.class_line == line)
            .or_else(|| self.classes.iter().find(|c| c.decl_start_line <= line && line <= c.class_line))
    }

    /// Finds a top-level class by name in this module (used for same-file resolution).
    pub fn top_level_class(&self, name: &str) -> Option<&PydanticClassInfo> {
        self.classes.iter().rfind(|c| c.is_top_level && c.name == name)
    }

    /// Finds any class by name in this module (used for same-file base class resolution).
    pub fn class_by_name(&self, name: &str) -> Option<&PydanticClassInfo> {
        self.classes.iter().rfind(|c| c.name == name)
    }
}

/// Parses `text` once and resolves the callee identifier for each `(start_byte, end_byte)`
/// diagnostic span. Entries that do not correspond to a recognized call expression return `None`.
pub fn python_call_targets(text: &str, ranges: &[(usize, usize)]) -> Vec<Option<PythonCallTarget>> {
    if ranges.is_empty() || text.len() > MAX_PARSE_BYTES {
        return vec![None; ranges.len()];
    }
    let Some(tree) = parse(python_language(), text, None) else {
        return vec![None; ranges.len()];
    };
    ranges.iter().map(|&(start, end)| call_target_at(&tree, text, start, end)).collect()
}

/// Parses `text` once and extracts all class definitions with their Pydantic base and `Field(...)`
/// positional-default facts.
pub fn parse_pydantic_module(text: &str) -> PydanticModule {
    if text.len() > MAX_PARSE_BYTES {
        return PydanticModule::default();
    }
    let Some(tree) = parse(python_language(), text, None) else {
        return PydanticModule::default();
    };
    let imports = PydanticImports::collect(tree.root_node(), text);
    let mut classes = Vec::new();
    collect_classes(tree.root_node(), text, &imports, &mut classes);
    PydanticModule { classes }
}

// ------------------------------------------------------------------ call target extraction

fn call_target_at(tree: &Tree, text: &str, start: usize, end: usize) -> Option<PythonCallTarget> {
    let bytes = text.as_bytes();
    let mut s = start.min(bytes.len());
    let mut e = end.min(bytes.len());
    if e < s {
        return None;
    }
    while s < e && bytes[s].is_ascii_whitespace() {
        s += 1;
    }
    while e > s && bytes[e - 1].is_ascii_whitespace() {
        e -= 1;
    }
    if s == e {
        return None;
    }

    let node = tree.root_node().descendant_for_byte_range(s, e)?;
    let call = find_matching_call(node, s, e)?;
    let func = call.child_by_field_name("function")?;
    let (name, expr, root_ident, ident_node) = extract_callee_ident(func, text)?;
    let pos = ident_node.start_position();
    let scope_byte = enclosing_shadowing_scope(call, &root_ident, text);
    Some(PythonCallTarget { name, expr, ident_line: pos.row as u32, ident_byte_col: pos.column, scope_byte })
}

/// Finds the `call` node whose whole span, callee span, or argument-list span matches `s..e`.
fn find_matching_call(mut node: Node<'_>, s: usize, e: usize) -> Option<Node<'_>> {
    loop {
        if node.kind() == "call" {
            let matches_call = node.start_byte() == s && node.end_byte() == e;
            let matches_func =
                node.child_by_field_name("function").is_some_and(|f| f.start_byte() == s && f.end_byte() == e);
            let matches_args =
                node.child_by_field_name("arguments").is_some_and(|a| a.start_byte() == s && a.end_byte() == e);
            if matches_call || matches_func || matches_args {
                return Some(node);
            }
            // If `s..e` is strictly smaller and doesn't match the call's own function/arguments,
            // do not jump to an enclosing outer call.
            return None;
        }
        node = node.parent()?;
    }
}

/// Extracts `(rightmost_name, full_dotted_expr, root_ident, rightmost_ident_node)` from a call's
/// `function` expression, unwrapping parentheses and generic subscripts (`Box[int]`).
fn extract_callee_ident<'a>(mut node: Node<'a>, text: &str) -> Option<(String, String, String, Node<'a>)> {
    loop {
        match node.kind() {
            "parenthesized_expression" => {
                node = node.named_child(0)?;
            }
            "subscript" => {
                node = node.child_by_field_name("value")?;
            }
            _ => break,
        }
    }
    extract_dotted_ident(node, text)
}

/// Extracts `(rightmost_name, full_dotted_expr, root_ident, rightmost_ident_node)` from an
/// `identifier` or `a.b.C` `attribute` chain.
fn extract_dotted_ident<'a>(node: Node<'a>, text: &str) -> Option<(String, String, String, Node<'a>)> {
    match node.kind() {
        "identifier" => {
            let name = slice(node, text);
            if name.is_empty() {
                return None;
            }
            Some((name.to_owned(), name.to_owned(), name.to_owned(), node))
        }
        "attribute" => {
            let attr = node.child_by_field_name("attribute")?;
            if attr.kind() != "identifier" {
                return None;
            }
            let attr_name = slice(attr, text);
            if attr_name.is_empty() {
                return None;
            }
            let mut parts = vec![attr_name];
            let mut cur = node.child_by_field_name("object")?;
            loop {
                match cur.kind() {
                    "identifier" => {
                        let root = slice(cur, text);
                        if root.is_empty() {
                            return None;
                        }
                        parts.push(root);
                        parts.reverse();
                        return Some((attr_name.to_owned(), parts.join("."), root.to_owned(), attr));
                    }
                    "attribute" => {
                        let seg = cur.child_by_field_name("attribute")?;
                        if seg.kind() != "identifier" {
                            return None;
                        }
                        parts.push(slice(seg, text));
                        cur = cur.child_by_field_name("object")?;
                    }
                    _ => return None,
                }
            }
        }
        _ => None,
    }
}

/// Returns `0` when `root_ident` is bound at module scope, or the start byte of the nearest
/// enclosing function/class that shadows `root_ident` (or binds `self`/`cls`).
fn enclosing_shadowing_scope(call: Node<'_>, root_ident: &str, text: &str) -> usize {
    let mut cur = call.parent();
    while let Some(node) = cur {
        match node.kind() {
            "function_definition" | "class_definition"
                if matches!(root_ident, "self" | "cls") || scope_binds_name(node, root_ident, text) =>
            {
                return node.start_byte();
            }
            _ => {}
        }
        cur = node.parent();
    }
    0
}

/// Conservative check for whether a function or class body directly binds `name` (parameters,
/// imports, assignments, or nested defs/classes).
fn scope_binds_name(scope: Node<'_>, name: &str, text: &str) -> bool {
    if scope.kind() == "function_definition"
        && let Some(params) = scope.child_by_field_name("parameters")
        && subtree_has_ident(params, name, text)
    {
        return true;
    }
    let Some(body) = scope.child_by_field_name("body") else {
        return false;
    };
    block_binds_name(body, name, text)
}

fn block_binds_name(block: Node<'_>, name: &str, text: &str) -> bool {
    let mut cursor = block.walk();
    for child in block.named_children(&mut cursor) {
        if stmt_binds_name(child, name, text) {
            return true;
        }
    }
    false
}

fn stmt_binds_name(node: Node<'_>, name: &str, text: &str) -> bool {
    match node.kind() {
        "function_definition" | "class_definition" => {
            node.child_by_field_name("name").is_some_and(|n| slice(n, text) == name)
        }
        "decorated_definition" => node
            .child_by_field_name("definition")
            .and_then(|d| d.child_by_field_name("name"))
            .is_some_and(|n| slice(n, text) == name),
        "import_statement" | "import_from_statement" => import_binds_name(node, name, text),
        "expression_statement" => node.named_child(0).is_some_and(|e| {
            e.kind() == "assignment" && e.child_by_field_name("left").is_some_and(|l| pattern_binds_name(l, name, text))
        }),
        "for_statement" => {
            node.child_by_field_name("left").is_some_and(|l| pattern_binds_name(l, name, text))
                || node.child_by_field_name("body").is_some_and(|b| block_binds_name(b, name, text))
        }
        "with_statement" | "if_statement" | "try_statement" | "while_statement" | "match_statement" => {
            let mut cursor = node.walk();
            node.named_children(&mut cursor).any(|c| match c.kind() {
                "block" => block_binds_name(c, name, text),
                "elif_clause" | "else_clause" | "except_clause" | "finally_clause" | "case_clause" | "with_clause"
                | "with_item" => stmt_binds_name(c, name, text),
                "as_pattern" => c.child_by_field_name("alias").is_some_and(|a| pattern_binds_name(a, name, text)),
                _ => false,
            })
        }
        "elif_clause" | "else_clause" | "finally_clause" | "case_clause" => node
            .child_by_field_name("consequence")
            .or_else(|| node.child_by_field_name("body"))
            .is_some_and(|b| block_binds_name(b, name, text)),
        "except_clause" => node.named_children(&mut node.walk()).any(|c| {
            (c.kind() == "as_pattern"
                && c.child_by_field_name("alias").is_some_and(|a| pattern_binds_name(a, name, text)))
                || (c.kind() == "block" && block_binds_name(c, name, text))
        }),
        "with_clause" | "with_item" => node.named_children(&mut node.walk()).any(|c| stmt_binds_name(c, name, text)),
        "as_pattern" => node.child_by_field_name("alias").is_some_and(|a| pattern_binds_name(a, name, text)),
        _ => false,
    }
}

fn pattern_binds_name(node: Node<'_>, name: &str, text: &str) -> bool {
    match node.kind() {
        "identifier" => slice(node, text) == name,
        "pattern_list" | "tuple_pattern" | "list_pattern" | "as_pattern_target" => {
            let mut cursor = node.walk();
            node.named_children(&mut cursor).any(|c| pattern_binds_name(c, name, text))
        }
        _ => false,
    }
}

fn import_binds_name(node: Node<'_>, name: &str, text: &str) -> bool {
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        match child.kind() {
            "aliased_import" => {
                if child.child_by_field_name("alias").is_some_and(|a| slice(a, text) == name) {
                    return true;
                }
            }
            "dotted_name" => {
                // Skip the `module_name` field of `import_from_statement`.
                if node.child_by_field_name("module_name").is_some_and(|m| m.id() == child.id()) {
                    continue;
                }
                let raw = slice(child, text);
                let bound = if node.kind() == "import_statement" { raw.split('.').next().unwrap_or("") } else { raw };
                if bound == name {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

fn subtree_has_ident(node: Node<'_>, name: &str, text: &str) -> bool {
    if node.kind() == "identifier" && slice(node, text) == name {
        return true;
    }
    let mut cursor = node.walk();
    node.named_children(&mut cursor).any(|c| subtree_has_ident(c, name, text))
}

// ------------------------------------------------------------------ Pydantic import & class extraction

#[derive(Default)]
struct PydanticImports {
    base_names: HashSet<String>,
    field_names: HashSet<String>,
    /// Local module names referring to `pydantic`, `pydantic.main`, `pydantic.fields`,
    /// `pydantic.v1`, `pydantic_settings`, or `sqlmodel`.
    modules: HashSet<String>,
    base_star: bool,
    field_star: bool,
}

impl PydanticImports {
    fn collect(root: Node<'_>, text: &str) -> Self {
        let mut out = Self::default();
        let mut stack = vec![root];
        while let Some(node) = stack.pop() {
            match node.kind() {
                "import_statement" => out.record_import(node, text),
                "import_from_statement" => out.record_import_from(node, text),
                _ => {
                    let mut cursor = node.walk();
                    for child in node.named_children(&mut cursor) {
                        stack.push(child);
                    }
                }
            }
        }
        out
    }

    fn record_import(&mut self, node: Node<'_>, text: &str) {
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            match child.kind() {
                "dotted_name" => {
                    let module = slice(child, text);
                    if is_pydantic_module_root(module) {
                        if let Some(root) = module.split('.').next() {
                            self.modules.insert(root.to_owned());
                        }
                        self.modules.insert(module.to_owned());
                    }
                }
                "aliased_import" => {
                    let Some(name_node) = child.child_by_field_name("name") else { continue };
                    let Some(alias_node) = child.child_by_field_name("alias") else { continue };
                    let module = slice(name_node, text);
                    let alias = slice(alias_node, text);
                    if is_pydantic_module_root(module) && !alias.is_empty() {
                        self.modules.insert(alias.to_owned());
                    }
                }
                _ => {}
            }
        }
    }

    fn record_import_from(&mut self, node: Node<'_>, text: &str) {
        let Some(module_node) = node.child_by_field_name("module_name") else {
            return;
        };
        let module = slice(module_node, text);
        let is_base_mod = is_pydantic_base_module(module);
        let is_field_mod = is_pydantic_field_module(module);
        let is_root_mod = is_pydantic_module_root(module);
        if !is_base_mod && !is_field_mod && !is_root_mod {
            return;
        }
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            if child.id() == module_node.id() {
                continue;
            }
            match child.kind() {
                "wildcard_import" => {
                    if is_base_mod {
                        self.base_star = true;
                    }
                    if is_field_mod {
                        self.field_star = true;
                    }
                }
                "dotted_name" => {
                    let imported = slice(child, text);
                    self.record_from_item(module, imported, imported, is_base_mod, is_field_mod);
                }
                "aliased_import" => {
                    let Some(name_node) = child.child_by_field_name("name") else { continue };
                    let Some(alias_node) = child.child_by_field_name("alias") else { continue };
                    self.record_from_item(
                        module,
                        slice(name_node, text),
                        slice(alias_node, text),
                        is_base_mod,
                        is_field_mod,
                    );
                }
                _ => {}
            }
        }
    }

    fn record_from_item(&mut self, module: &str, imported: &str, local: &str, is_base_mod: bool, is_field_mod: bool) {
        if local.is_empty() {
            return;
        }
        if is_base_mod && is_pydantic_base_class_name(imported) {
            self.base_names.insert(local.to_owned());
        }
        if is_field_mod && imported == "Field" {
            self.field_names.insert(local.to_owned());
        }
        // e.g. `from pydantic import v1 as pv1` or `from pydantic import fields as pf`
        if module == "pydantic" && matches!(imported, "v1" | "main" | "fields") {
            self.modules.insert(local.to_owned());
        }
    }

    fn is_pydantic_base(&self, name: &str, expr: &str) -> bool {
        if expr == name {
            return self.base_names.contains(name) || (self.base_star && is_pydantic_base_class_name(name));
        }
        if !is_pydantic_base_class_name(name) {
            return false;
        }
        let Some((prefix, _)) = expr.rsplit_once('.') else {
            return false;
        };
        self.matches_module_prefix(prefix)
    }

    fn is_pydantic_field_call(&self, name: &str, expr: &str) -> bool {
        if expr == name {
            return self.field_names.contains(name) || (self.field_star && name == "Field");
        }
        if name != "Field" {
            return false;
        }
        let Some((prefix, _)) = expr.rsplit_once('.') else {
            return false;
        };
        self.matches_module_prefix(prefix)
    }

    fn matches_module_prefix(&self, prefix: &str) -> bool {
        if self.modules.contains(prefix) {
            return true;
        }
        // e.g. `pydantic.v1.BaseModel` or `pd.fields.Field` when `pd` is imported as `pydantic`.
        prefix.split('.').next().is_some_and(|head| self.modules.contains(head))
    }
}

fn is_pydantic_module_root(module: &str) -> bool {
    matches!(
        module,
        "pydantic"
            | "pydantic.main"
            | "pydantic.fields"
            | "pydantic.v1"
            | "pydantic.v1.main"
            | "pydantic.v1.fields"
            | "pydantic_settings"
            | "pydantic_settings.main"
            | "sqlmodel"
    )
}

fn is_pydantic_base_module(module: &str) -> bool {
    matches!(
        module,
        "pydantic"
            | "pydantic.main"
            | "pydantic.v1"
            | "pydantic.v1.main"
            | "pydantic_settings"
            | "pydantic_settings.main"
            | "sqlmodel"
    )
}

fn is_pydantic_field_module(module: &str) -> bool {
    matches!(
        module,
        "pydantic" | "pydantic.fields" | "pydantic.v1" | "pydantic.v1.fields" | "pydantic_settings" | "sqlmodel"
    )
}

fn is_pydantic_base_class_name(name: &str) -> bool {
    matches!(name, "BaseModel" | "BaseSettings" | "SQLModel")
}

fn collect_classes(node: Node<'_>, text: &str, imports: &PydanticImports, out: &mut Vec<PydanticClassInfo>) {
    if node.kind() == "class_definition"
        && let Some(info) = extract_class(node, text, imports)
    {
        out.push(info);
    }
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        collect_classes(child, text, imports, out);
    }
}

fn extract_class(node: Node<'_>, text: &str, imports: &PydanticImports) -> Option<PydanticClassInfo> {
    let name_node = node.child_by_field_name("name")?;
    let name = slice(name_node, text);
    if name.is_empty() {
        return None;
    }
    let class_line = node.start_position().row as u32;
    let decl_node = node.parent().filter(|p| p.kind() == "decorated_definition").unwrap_or(node);
    let decl_start_line = decl_node.start_position().row as u32;
    let is_top_level = decl_node.parent().is_some_and(|p| p.kind() == "module");

    let mut bases = Vec::new();
    if let Some(supers) = node.child_by_field_name("superclasses") {
        let mut cursor = supers.walk();
        for base in supers.named_children(&mut cursor) {
            if matches!(base.kind(), "keyword_argument" | "list_splat" | "dictionary_splat" | "comment") {
                continue;
            }
            if let Some((base_name, expr, _, ident_node)) = extract_callee_ident(base, text) {
                let pos = ident_node.start_position();
                let is_pydantic_base = imports.is_pydantic_base(&base_name, &expr);
                bases.push(PydanticBaseRef {
                    name: base_name,
                    expr,
                    ident_line: pos.row as u32,
                    ident_byte_col: pos.column,
                    is_pydantic_base,
                });
            }
        }
    }

    let mut has_custom_init = false;
    let mut fields = Vec::new();
    if let Some(body) = node.child_by_field_name("body") {
        let mut cursor = body.walk();
        for stmt in body.named_children(&mut cursor) {
            match stmt.kind() {
                "function_definition" => {
                    if stmt.child_by_field_name("name").is_some_and(|n| slice(n, text) == "__init__") {
                        has_custom_init = true;
                    }
                }
                "decorated_definition" => {
                    if stmt
                        .child_by_field_name("definition")
                        .filter(|d| d.kind() == "function_definition")
                        .and_then(|d| d.child_by_field_name("name"))
                        .is_some_and(|n| slice(n, text) == "__init__")
                    {
                        has_custom_init = true;
                    }
                }
                "expression_statement" => {
                    if let Some(assign) = stmt.named_child(0).filter(|n| n.kind() == "assignment")
                        && let Some(field) = extract_field_decl(assign, text, imports)
                    {
                        fields.push(field);
                    }
                }
                _ => {}
            }
        }
    }

    Some(PydanticClassInfo {
        name: name.to_owned(),
        decl_start_line,
        class_line,
        is_top_level,
        bases,
        has_custom_init,
        fields,
    })
}

fn extract_field_decl(assign: Node<'_>, text: &str, imports: &PydanticImports) -> Option<PydanticFieldDecl> {
    let left = assign.child_by_field_name("left")?;
    if left.kind() != "identifier" {
        return None;
    }
    let field_name = slice(left, text);
    if field_name.is_empty() {
        return None;
    }
    if assign.child_by_field_name("type").is_some_and(|t| is_classvar_annotation(t, text)) {
        return None;
    }

    let mut param_names = vec![field_name.to_owned()];
    let mut has_positional_field_default = false;

    if let Some(mut right) = assign.child_by_field_name("right") {
        while right.kind() == "parenthesized_expression" {
            let Some(inner) = right.named_child(0) else { break };
            right = inner;
        }
        if right.kind() == "call"
            && let Some(func) = right.child_by_field_name("function")
            && let Some((callee_name, expr, _, _)) = extract_callee_ident(func, text)
            && imports.is_pydantic_field_call(&callee_name, &expr)
            && let Some(args) = right.child_by_field_name("arguments")
        {
            let info = inspect_field_call_args(args, text);
            if let Some(alias) = info.alias
                && !param_names.contains(&alias)
            {
                param_names.push(alias);
            }
            has_positional_field_default = info.has_positional_default && !info.init_false;
        }
    }

    Some(PydanticFieldDecl { param_names, has_positional_field_default })
}

struct FieldCallArgs {
    has_positional_default: bool,
    init_false: bool,
    alias: Option<String>,
}

fn inspect_field_call_args(args: Node<'_>, text: &str) -> FieldCallArgs {
    let mut result = FieldCallArgs { has_positional_default: false, init_false: false, alias: None };
    let mut first_seen = false;
    let mut cursor = args.walk();
    for arg in args.named_children(&mut cursor) {
        if arg.kind() == "comment" {
            continue;
        }
        if !first_seen {
            first_seen = true;
            if !matches!(arg.kind(), "keyword_argument" | "list_splat" | "dictionary_splat") {
                result.has_positional_default = !is_required_sentinel(arg, text);
            }
        }
        if arg.kind() == "keyword_argument"
            && let Some(key) = arg.child_by_field_name("name")
            && let Some(val) = arg.child_by_field_name("value")
        {
            match slice(key, text) {
                "init" if val.kind() == "false" => result.init_false = true,
                "alias" => {
                    if let Some(alias) = plain_string_literal(val, text) {
                        result.alias = Some(alias);
                    }
                }
                _ => {}
            }
        }
    }
    result
}

/// True when the first positional argument to `Field(...)` denotes a required field
/// (`...`, `Ellipsis`, `PydanticUndefined`, `Undefined`).
fn is_required_sentinel(mut node: Node<'_>, text: &str) -> bool {
    while node.kind() == "parenthesized_expression" {
        let Some(inner) = node.named_child(0) else { break };
        node = inner;
    }
    match node.kind() {
        "ellipsis" => true,
        "identifier" => matches!(slice(node, text), "Ellipsis" | "PydanticUndefined" | "Undefined"),
        "attribute" => node
            .child_by_field_name("attribute")
            .is_some_and(|a| matches!(slice(a, text), "PydanticUndefined" | "Undefined")),
        _ => false,
    }
}

/// Extracts a plain (non-f-string, non-bytes) Python string literal with no escape ambiguity.
fn plain_string_literal(node: Node<'_>, text: &str) -> Option<String> {
    if node.kind() != "string" {
        return None;
    }
    let raw = slice(node, text);
    // Skip prefixes like f"", b"", r"" (only plain strings are safe unescaped identifiers).
    let inner = raw
        .strip_prefix("\"\"\"")
        .and_then(|s| s.strip_suffix("\"\"\""))
        .or_else(|| raw.strip_prefix("'''").and_then(|s| s.strip_suffix("'''")))
        .or_else(|| raw.strip_prefix('"').and_then(|s| s.strip_suffix('"')))
        .or_else(|| raw.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))?;
    if inner.is_empty() || inner.contains('\\') {
        return None;
    }
    Some(inner.to_owned())
}

fn is_classvar_annotation(type_node: Node<'_>, text: &str) -> bool {
    let raw = slice(type_node, text).trim();
    raw == "ClassVar"
        || raw.starts_with("ClassVar[")
        || raw.starts_with("typing.ClassVar")
        || raw.starts_with("t.ClassVar")
}

fn slice<'a>(node: Node<'_>, text: &'a str) -> &'a str {
    text.get(node.start_byte()..node.end_byte()).unwrap_or("")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_call_targets_for_simple_qualified_generic_and_multiline_calls() {
        let src = r#"from pkg import ToolResult, Box
import mod

def run():
    a = ToolResult(success=False, error="bad")
    b = mod.ToolResult(
        success=False,
        error="bad",
    )
    c = Box[int](value=1)
"#;
        let find = |needle: &str| {
            let s = src.find(needle).unwrap();
            (s, s + needle.len())
        };
        let r1 = find(r#"ToolResult(success=False, error="bad")"#);
        let r2 = find("mod.ToolResult(\n        success=False,\n        error=\"bad\",\n    )");
        let r3 = find("Box[int](value=1)");
        let targets = python_call_targets(src, &[r1, r2, r3]);

        let t1 = targets[0].as_ref().unwrap();
        assert_eq!(t1.name, "ToolResult");
        assert_eq!(t1.expr, "ToolResult");
        assert_eq!(t1.ident_line, 4);
        assert_eq!(t1.scope_byte, 0);

        let t2 = targets[1].as_ref().unwrap();
        assert_eq!(t2.name, "ToolResult");
        assert_eq!(t2.expr, "mod.ToolResult");
        assert_eq!(t2.ident_line, 5);
        assert_eq!(t2.ident_byte_col, 12); // `mod.` starts at col 8, `ToolResult` at col 12
        assert_eq!(t2.scope_byte, 0);

        let t3 = targets[2].as_ref().unwrap();
        assert_eq!(t3.name, "Box");
        assert_eq!(t3.expr, "Box");
        assert_eq!(t3.ident_line, 9);
    }

    #[test]
    fn distinguishes_shadowed_callee_scopes() {
        let src = r#"from pkg import Model

def f1():
    return Model()

def f2():
    from other import Model
    return Model()
"#;
        let first = src.find("Model()").unwrap();
        let second = src.rfind("Model()").unwrap();
        let targets = python_call_targets(src, &[(first, first + 7), (second, second + 7)]);
        assert_eq!(targets[0].as_ref().unwrap().scope_byte, 0);
        assert_ne!(targets[1].as_ref().unwrap().scope_byte, 0);
    }

    #[test]
    fn parses_pydantic_positional_field_defaults_and_required_sentinels() {
        let src = r#"from typing import Any, ClassVar, Dict, List, Optional
from pydantic import BaseModel, Field
from pydantic_core import PydanticUndefined

class ToolResult(BaseModel):
    version: ClassVar[int] = 1
    success: bool = Field(..., description="Execution successful")
    req_ellipsis: str = Field(Ellipsis, description="req")
    req_undef: str = Field(PydanticUndefined, description="req")
    req_kw_only: str = Field(description="req")
    req_bare: int
    output: Any = Field(None, description="Output data")
    error: Optional[str] = Field(None, description="Error message if failed")
    metadata: Dict[str, Any] = Field(default_factory=dict, description="Additional metadata")
    truncated: bool = Field(False, description="Whether output was truncated")
    aliased: Optional[str] = Field(None, alias="aliasedParam")
    no_init: Optional[str] = Field(None, init=False)
"#;
        let module = parse_pydantic_module(src);
        let cls = module.class_by_name("ToolResult").unwrap();
        assert!(!cls.has_custom_init);
        assert_eq!(cls.bases.len(), 1);
        assert!(cls.bases[0].is_pydantic_base);

        let by_name = |n: &str| {
            cls.fields.iter().find(|f| f.param_names.iter().any(|p| p == n)).map(|f| f.has_positional_field_default)
        };
        // ClassVar is skipped.
        assert_eq!(by_name("version"), None);
        // Required fields are false.
        assert_eq!(by_name("success"), Some(false));
        assert_eq!(by_name("req_ellipsis"), Some(false));
        assert_eq!(by_name("req_undef"), Some(false));
        assert_eq!(by_name("req_kw_only"), Some(false));
        assert_eq!(by_name("req_bare"), Some(false));
        assert_eq!(by_name("metadata"), Some(false));
        assert_eq!(by_name("no_init"), Some(false));
        // Positional defaults are true, including alias.
        assert_eq!(by_name("output"), Some(true));
        assert_eq!(by_name("error"), Some(true));
        assert_eq!(by_name("truncated"), Some(true));
        assert_eq!(by_name("aliased"), Some(true));
        assert_eq!(by_name("aliasedParam"), Some(true));
    }

    #[test]
    fn recognizes_aliased_pydantic_imports_and_custom_init() {
        let src = r#"import pydantic as pd
from pydantic import Field as F

class A(pd.BaseModel):
    x: int = F(0)
    y: str = pd.Field("hi")

class B(pd.BaseModel):
    x: int = F(0)
    def __init__(self, x: int):
        super().__init__(x=x)
"#;
        let module = parse_pydantic_module(src);
        let a = module.class_by_name("A").unwrap();
        assert!(a.bases[0].is_pydantic_base);
        assert!(!a.has_custom_init);
        assert!(a.fields.iter().all(|f| f.has_positional_field_default));

        let b = module.class_by_name("B").unwrap();
        assert!(b.has_custom_init);
    }

    #[test]
    fn ignores_non_pydantic_field_calls() {
        let src = r#"from dataclasses import dataclass, field

@dataclass
class Plain:
    x: int = field(default=1)
"#;
        let module = parse_pydantic_module(src);
        let cls = module.class_by_name("Plain").unwrap();
        assert!(cls.bases.is_empty());
        assert!(cls.fields.iter().all(|f| !f.has_positional_field_default));
    }

    #[test]
    fn class_at_line_matches_class_and_decorator_lines() {
        let src = r#"from typing import final
from pydantic import BaseModel, Field

@final
class Model(BaseModel):
    x: int = Field(1)
"#;
        let module = parse_pydantic_module(src);
        assert_eq!(module.class_at_line(3).unwrap().name, "Model");
        assert_eq!(module.class_at_line(4).unwrap().name, "Model");
        assert!(module.class_at_line(0).is_none());
    }
}

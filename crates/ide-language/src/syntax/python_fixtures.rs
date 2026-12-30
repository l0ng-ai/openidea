//! pytest fixtures in one Python module: the fixtures it defines (`@pytest.fixture`), the
//! places it names one (a test's or fixture's parameters, `usefixtures("x")`,
//! `getfixturevalue("x")`) and the plugin modules it loads (`pytest_plugins`). From the
//! syntax tree only; [`resolve_fixture`] then picks the definition pytest uses, given the
//! modules a test sees, nearest first.

use super::lines::LineIndex;
use crate::{LanguageId, Syntax};
use ide_core::{Pos, Range};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tree_sitter::{Node, Tree};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PytestModule {
    pub fixtures: Vec<PytestFixture>,
    pub uses: Vec<PytestFixtureUse>,
    /// Where a fixture name may be typed: completion offers the visible fixtures there.
    pub slots: Vec<PytestFixtureSlot>,
    /// Modules named by a module-level `pytest_plugins`, as written (`pkg.fixtures`).
    pub plugins: Vec<String>,
    /// Module-level `from … import …`: pytest takes an imported fixture as the module's own.
    pub imports: Vec<PytestImport>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PytestImport {
    /// As written, leading dots of a relative import included (`.fixtures`).
    pub module: String,
    /// The imported name, `*` for a star import.
    pub name: String,
    /// The name it is bound to here (`as …`, else the name).
    pub alias: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PytestFixture {
    /// The name tests ask for: the `name=` argument, else the function's name.
    pub name: String,
    /// That name in the source: the function name, or the `name=` string's content.
    pub selection: Range,
    /// The class whose method it is; only that class's tests see it.
    pub class: Option<String>,
    /// Named by `name="…"`: renaming it leaves the function alone.
    pub by_argument: bool,
    /// The function's name, which an import names it by.
    pub function: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PytestFixtureUseKind {
    Parameter,
    UseFixtures,
    GetFixtureValue,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PytestFixtureUse {
    pub name: String,
    pub range: Range,
    pub kind: PytestFixtureUseKind,
    pub class: Option<String>,
    /// The fixture whose parameter this is: `def tasks(tasks)` asks for the next `tasks` outward.
    pub in_fixture: Option<String>,
    /// For a parameter: the names in the function's body that read it (attribute names and
    /// keyword argument names left out), which a rename of the fixture renames too.
    pub body: Vec<Range>,
    /// For a parameter: the names its function already uses (its parameters, the names in its
    /// body), which a renamed fixture must not take.
    pub taken: Arc<[String]>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PytestFixtureSlot {
    /// A test's or fixture's parameter list, or the content of a `usefixtures` /
    /// `getfixturevalue` string (empty strings included).
    pub range: Range,
    pub class: Option<String>,
}

impl PytestModule {
    /// The use whose name covers `pos` (its end included, where a caret after the name sits).
    pub fn use_at(&self, pos: Pos) -> Option<&PytestFixtureUse> {
        self.uses.iter().find(|u| u.range.start <= pos && pos <= u.range.end)
    }

    /// The use at `pos`, or the use whose parameter is read in a function body at `pos`; with
    /// the range of the name there.
    pub fn use_or_read_at(&self, pos: Pos) -> Option<(&PytestFixtureUse, Range)> {
        let covers = |r: &Range| r.start <= pos && pos <= r.end;
        self.use_at(pos)
            .map(|u| (u, u.range))
            .or_else(|| self.uses.iter().find_map(|u| u.body.iter().find(|r| covers(r)).map(|r| (u, *r))))
    }

    /// The fixture whose name (function name or `name=` string) covers `pos`.
    pub fn definition_at(&self, pos: Pos) -> Option<usize> {
        self.fixtures.iter().position(|f| f.selection.start <= pos && pos <= f.selection.end)
    }

    /// The slot holding `pos`.
    pub fn slot_at(&self, pos: Pos) -> Option<&PytestFixtureSlot> {
        self.slots.iter().filter(|s| s.range.start <= pos && pos <= s.range.end).min_by_key(|s| s.range.end)
    }
}

impl Syntax {
    /// The pytest fixtures a Python `text` defines and names; empty for other languages.
    pub fn pytest_module(&self, lang: &LanguageId, text: &str) -> PytestModule {
        self.analyze(lang, text, |g, tree, text| (g.spec.name == "python").then(|| extract(tree, text)))
            .unwrap_or_default()
    }
}

/// The fixture pytest uses for a name asked in `layers[0]` (the module), `class` being the
/// asking test's class, the later layers being the `conftest.py` files from the module's
/// folder upward, then plugins and pytest's own modules. `overriding`: the asker is a fixture
/// of that same name, which gets the next definition outward. Returns (layer, fixture) indexes.
pub fn resolve_fixture(
    layers: &[&PytestModule],
    name: &str,
    class: Option<&str>,
    overriding: bool,
) -> Option<(usize, usize)> {
    visible(layers, class).filter(|&(l, f)| layers[l].fixtures[f].name == name).nth(usize::from(overriding))
}

/// The fixtures a test of `class` in `layers[0]` sees, nearest first, one per name.
pub fn visible_fixtures(layers: &[&PytestModule], class: Option<&str>) -> Vec<(usize, usize)> {
    let mut seen = std::collections::HashSet::new();
    visible(layers, class).filter(|&(l, f)| seen.insert(layers[l].fixtures[f].name.as_str())).collect()
}

/// Every fixture visible from `class` in `layers[0]`, nearest first: the class's own, then
/// the module's, then each later layer's module-level ones. Within one scope the last
/// definition of a name wins, as Python rebinds it.
fn visible<'a>(layers: &'a [&'a PytestModule], class: Option<&'a str>) -> impl Iterator<Item = (usize, usize)> + 'a {
    let scopes = layers.iter().enumerate().flat_map(move |(l, m)| {
        let own = (l == 0).then_some(class).flatten().map(|c| (l, m, Some(c)));
        own.into_iter().chain(std::iter::once((l, m, None)))
    });
    scopes.flat_map(|(l, m, scope)| {
        let mut seen = HashSet::new();
        let mut picked: Vec<(usize, usize)> = Vec::new();
        for (f, fixture) in m.fixtures.iter().enumerate().rev() {
            if fixture.class.as_deref() == scope && seen.insert(fixture.name.as_str()) {
                picked.push((l, f));
            }
        }
        picked.reverse();
        picked
    })
}

fn extract(tree: &Tree, text: &str) -> PytestModule {
    let idx = LineIndex::new(text);
    let mut out = PytestModule::default();
    let root = tree.root_node();
    let mut cursor = root.walk();
    for node in root.named_children(&mut cursor) {
        statement(node, None, text, &idx, &mut out);
    }
    // `usefixtures` / `getfixturevalue` calls wherever they are.
    if has_fixture_calls(text) {
        let mut walker = root.walk();
        visit(&mut walker, &mut |node| {
            if node.kind() == "call" {
                fixture_call(node, text, &idx, &mut out);
            }
        });
    }
    out
}

/// Whether `text` can hold a call [`fixture_call`] matches: its callee is `usefixtures`,
/// `….usefixtures` or `….getfixturevalue`. Keep the spellings in sync with `fixture_call`.
fn has_fixture_calls(text: &str) -> bool {
    text.contains("usefixtures") || text.contains("getfixturevalue")
}

/// A top-level statement, or one in a class body (`class` set).
fn statement(node: Node, class: Option<&str>, text: &str, idx: &LineIndex, out: &mut PytestModule) {
    let (definition, decorators) = match node.kind() {
        "decorated_definition" => {
            let mut c = node.walk();
            let decorators: Vec<Node> = node.children(&mut c).filter(|n| n.kind() == "decorator").collect();
            let Some(definition) = node.child_by_field_name("definition") else { return };
            (definition, decorators)
        }
        _ => (node, Vec::new()),
    };
    match definition.kind() {
        "function_definition" => function(definition, &decorators, class, &[], text, idx, out),
        "class_definition" if class.is_none() => {
            let Some(name) = definition.child_by_field_name("name") else { return };
            let name = slice(name, text);
            let Some(body) = definition.child_by_field_name("body") else { return };
            // `@pytest.mark.parametrize` on the class names arguments of every test in it.
            let class_args = parametrized(&decorators, text, idx);
            let mut c = body.walk();
            for child in body.named_children(&mut c) {
                let (def, decs) = match child.kind() {
                    "decorated_definition" => {
                        let mut c2 = child.walk();
                        let decs: Vec<Node> = child.children(&mut c2).filter(|n| n.kind() == "decorator").collect();
                        match child.child_by_field_name("definition") {
                            Some(d) => (d, decs),
                            None => continue,
                        }
                    }
                    _ => (child, Vec::new()),
                };
                if def.kind() == "function_definition" {
                    function(def, &decs, Some(name), &class_args, text, idx, out);
                }
            }
        }
        "expression_statement" if class.is_none() => plugins(definition, text, idx, &mut out.plugins),
        "import_from_statement" if class.is_none() => imports(definition, text, &mut out.imports),
        _ => {}
    }
}

fn function(
    def: Node,
    decorators: &[Node],
    class: Option<&str>,
    class_args: &[String],
    text: &str,
    idx: &LineIndex,
    out: &mut PytestModule,
) {
    let Some(name_node) = def.child_by_field_name("name") else { return };
    let name = text_of(name_node, text);
    let fixture = decorators.iter().find_map(|d| fixture_decorator(*d, text, idx));
    let is_test = name.starts_with("test") && class.is_none_or(|c| c.starts_with("Test"));
    if fixture.is_none() && !is_test {
        return;
    }
    let fixture_name = fixture.as_ref().and_then(|f| f.as_ref().map(|(n, _)| n.clone())).unwrap_or(name.clone());
    if let Some(f) = &fixture {
        let selection = match f {
            Some((_, string)) => *string,
            None => idx.range(name_node.start_byte(), name_node.end_byte()),
        };
        out.fixtures.push(PytestFixture {
            name: fixture_name.clone(),
            selection,
            class: class.map(str::to_owned),
            by_argument: f.is_some(),
            function: name.clone(),
        });
    }
    let Some(params) = def.child_by_field_name("parameters") else { return };
    out.slots.push(PytestFixtureSlot {
        range: idx.range(params.start_byte(), params.end_byte()),
        class: class.map(str::to_owned),
    });
    // Arguments `parametrize` supplies are no fixtures (unless indirect).
    let mut skip: Vec<String> = parametrized(decorators, text, idx);
    skip.extend_from_slice(class_args);
    let mut c = params.walk();
    let param_nodes: Vec<Node> = params.named_children(&mut c).collect();
    let mut taken: Vec<&str> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for p in &param_nodes {
        if let Some(param_name) = parameter_name(*p, text) {
            seen.insert(param_name);
            taken.push(param_name);
        }
    }
    let mut accepted: Vec<(String, Node, usize)> = Vec::new();
    let mut unique: Vec<String> = Vec::new();
    let mut by_name: HashMap<String, usize> = HashMap::new();
    let mut counts: Vec<usize> = Vec::new();
    for (i, param) in param_nodes.iter().enumerate() {
        let param = *param;
        let ident = match param.kind() {
            "identifier" => param,
            "typed_parameter" => match param.named_child(0) {
                Some(n) if n.kind() == "identifier" => n,
                _ => continue,
            },
            // Defaulted parameters, `*args`, `**kwargs`: no fixtures.
            _ => continue,
        };
        let param_name = text_of(ident, text);
        if (i == 0 && class.is_some() && (param_name == "self" || param_name == "cls")) || skip.contains(&param_name) {
            continue;
        }
        let name_idx = *by_name.entry(param_name.clone()).or_insert_with(|| {
            let u = unique.len();
            unique.push(param_name.clone());
            counts.push(0);
            u
        });
        counts[name_idx] += 1;
        accepted.push((param_name, ident, name_idx));
    }
    if accepted.is_empty() {
        return;
    }
    let (mut reads, taken_names) = {
        let mut walk = BodyWalk {
            text,
            idx,
            unique: &unique,
            by_name: &by_name,
            reads: vec![Vec::new(); unique.len()],
            taken,
            seen,
        };
        if let Some(body) = def.child_by_field_name("body") {
            let active: Vec<usize> = (0..unique.len()).collect();
            walk.walk(body, &active, true);
        }
        (walk.reads, walk.taken)
    };
    let taken: Arc<[String]> = taken_names.into_iter().map(str::to_owned).collect();
    for (param_name, ident, name_idx) in accepted {
        let body = if counts[name_idx] == 1 { std::mem::take(&mut reads[name_idx]) } else { reads[name_idx].clone() };
        counts[name_idx] -= 1;
        let taken = Arc::clone(&taken);
        out.uses.push(PytestFixtureUse {
            name: param_name,
            range: idx.range(ident.start_byte(), ident.end_byte()),
            kind: PytestFixtureUseKind::Parameter,
            class: class.map(str::to_owned),
            in_fixture: fixture.is_some().then(|| fixture_name.clone()),
            body,
            taken,
        });
    }
}

/// The name a parameter node binds (`x`, `x: int`, `x=1`, `*x`, `**x`).
fn parameter_name<'a>(param: Node, text: &'a str) -> Option<&'a str> {
    let ident = match param.kind() {
        "identifier" => param,
        "typed_parameter" | "list_splat_pattern" | "dictionary_splat_pattern" => {
            let mut c = param.walk();
            param.named_children(&mut c).find(|n| n.kind() == "identifier")?
        }
        "default_parameter" | "typed_default_parameter" => param.child_by_field_name("name")?,
        _ => return None,
    };
    Some(text.get(ident.byte_range()).unwrap_or_default())
}

/// Whether `node` (a nested function, lambda or comprehension) binds `name` itself, so its
/// `name` is another variable.
fn rebinds(node: Node, name: &str, text: &str) -> bool {
    match node.kind() {
        "function_definition" | "lambda" => node.child_by_field_name("parameters").is_some_and(|params| {
            let mut c = params.walk();
            params.named_children(&mut c).any(|p| parameter_name(p, text) == Some(name))
        }),
        "list_comprehension" | "set_comprehension" | "dictionary_comprehension" | "generator_expression" => {
            let mut c = node.walk();
            node.named_children(&mut c).filter(|n| n.kind() == "for_in_clause").any(|clause| {
                let mut found = false;
                if let Some(left) = clause.child_by_field_name("left") {
                    let mut cursor = left.walk();
                    visit(&mut cursor, &mut |n| found |= n.kind() == "identifier" && slice(n, text) == name);
                }
                found
            })
        }
        _ => false,
    }
}

/// The body walk for one function: records the names the body uses (`taken`) and, per
/// parameter, the identifiers that read it. Nested scopes that rebind a parameter hide its reads
/// below them, except for the parts evaluated outside (`evaluated_outside`).
struct BodyWalk<'a> {
    text: &'a str,
    idx: &'a LineIndex<'a>,
    unique: &'a [String],
    by_name: &'a HashMap<String, usize>,
    reads: Vec<Vec<Range>>,
    taken: Vec<&'a str>,
    seen: HashSet<&'a str>,
}

impl BodyWalk<'_> {
    fn walk(&mut self, n: Node, active: &[usize], collect_taken: bool) {
        let text = self.text;
        let idx = self.idx;
        if n.kind() == "identifier" {
            let field_of =
                |parent: Node, field: &str| parent.child_by_field_name(field).is_some_and(|c| c.id() == n.id());
            let excluded = n.parent().is_some_and(|parent| {
                (parent.kind() == "attribute" && field_of(parent, "attribute"))
                    || (parent.kind() == "keyword_argument" && field_of(parent, "name"))
            });
            if excluded {
                return;
            }
            let name = text.get(n.byte_range()).unwrap_or_default();
            if collect_taken && self.seen.insert(name) {
                self.taken.push(name);
            }
            if let Some(u) = self.by_name.get(name).copied()
                && active.contains(&u)
            {
                self.reads[u].push(idx.range(n.start_byte(), n.end_byte()));
            }
            return;
        }
        let mut rebound: Vec<usize> = Vec::new();
        if matches!(
            n.kind(),
            "function_definition"
                | "lambda"
                | "list_comprehension"
                | "set_comprehension"
                | "dictionary_comprehension"
                | "generator_expression"
        ) {
            for &u in active {
                if rebinds(n, &self.unique[u], text) {
                    rebound.push(u);
                }
            }
        }
        let rest = if rebound.is_empty() {
            None
        } else {
            for outer in evaluated_outside(n) {
                self.walk(outer, &rebound, false);
            }
            Some(active.iter().copied().filter(|u| !rebound.contains(u)).collect::<Vec<usize>>())
        };
        let child_active = rest.as_deref().unwrap_or(active);
        if !collect_taken && child_active.is_empty() {
            return;
        }
        let mut c = n.walk();
        for child in n.children(&mut c) {
            self.walk(child, child_active, collect_taken);
        }
    }
}

/// The parts of a nested function, lambda or comprehension that run in the enclosing scope.
fn evaluated_outside(n: Node) -> Vec<Node> {
    let mut out = Vec::new();
    if let Some(params) = n.child_by_field_name("parameters") {
        let mut c = params.walk();
        for p in params.named_children(&mut c) {
            out.extend(["value", "type"].iter().filter_map(|f| p.child_by_field_name(f)));
        }
        out.extend(n.child_by_field_name("return_type"));
    } else {
        let mut c = n.walk();
        let first = n.named_children(&mut c).find(|c| c.kind() == "for_in_clause");
        out.extend(first.and_then(|clause| clause.child_by_field_name("right")));
    }
    out
}

/// `from a.b import x, y as z` / `from . import *`.
fn imports(statement: Node, text: &str, out: &mut Vec<PytestImport>) {
    let Some(module) = statement.child_by_field_name("module_name").map(|m| text_of(m, text)) else { return };
    let mut c = statement.walk();
    for child in statement.named_children(&mut c) {
        let (name, alias) = match child.kind() {
            "wildcard_import" => ("*".to_owned(), "*".to_owned()),
            "aliased_import" => match (child.child_by_field_name("name"), child.child_by_field_name("alias")) {
                (Some(n), Some(a)) => (text_of(n, text), text_of(a, text)),
                _ => continue,
            },
            "dotted_name"
                if child.start_byte() > statement.child_by_field_name("module_name").map_or(0, |m| m.end_byte()) =>
            {
                (text_of(child, text), text_of(child, text))
            }
            _ => continue,
        };
        out.push(PytestImport { module: module.clone(), name, alias });
    }
}

/// `Some(None)` for `@pytest.fixture` / `@fixture(...)`, `Some(Some((name, range)))` with a
/// `name="…"` argument, `None` for any other decorator.
fn fixture_decorator(decorator: Node, text: &str, idx: &LineIndex) -> Option<Option<(String, Range)>> {
    let expr = decorator.named_child(0)?;
    let (callee, args) = match expr.kind() {
        "call" => (expr.child_by_field_name("function")?, expr.child_by_field_name("arguments")),
        _ => (expr, None),
    };
    let callee = slice(callee, text);
    if callee != "fixture" && !callee.ends_with(".fixture") {
        return None;
    }
    let named = args.and_then(|args| {
        let mut c = args.walk();
        args.named_children(&mut c).find_map(|a| {
            if a.kind() != "keyword_argument" || a.child_by_field_name("name").map(|n| slice(n, text))? != "name" {
                return None;
            }
            string_content(a.child_by_field_name("value")?, text, idx)
        })
    });
    Some(named)
}

/// The argument names of `@pytest.mark.parametrize("a, b", …)` decorators that are passed
/// directly (no `indirect=`).
fn parametrized(decorators: &[Node], text: &str, idx: &LineIndex) -> Vec<String> {
    let mut out = Vec::new();
    for d in decorators {
        let Some(call) = d.named_child(0).filter(|n| n.kind() == "call") else { continue };
        let Some(callee) = call.child_by_field_name("function") else { continue };
        if !slice(callee, text).ends_with("parametrize") {
            continue;
        }
        let Some(args) = call.child_by_field_name("arguments") else { continue };
        let mut c = args.walk();
        let all: Vec<Node> = args.named_children(&mut c).collect();
        let indirect = all.iter().any(|a| {
            a.kind() == "keyword_argument"
                && a.child_by_field_name("name").is_some_and(|n| slice(n, text) == "indirect")
                && a.child_by_field_name("value").is_some_and(|v| slice(v, text) != "False")
        });
        if indirect {
            continue;
        }
        let first = all.iter().find(|a| a.kind() != "keyword_argument");
        let names: Vec<String> = match first {
            Some(n) if n.kind() == "string" => string_content(*n, text, idx)
                .map(|(s, _)| s.split(',').map(|p| p.trim().to_owned()).collect())
                .unwrap_or_default(),
            Some(n) if matches!(n.kind(), "list" | "tuple") => {
                let mut c = n.walk();
                n.named_children(&mut c).filter_map(|e| string_content(e, text, idx).map(|(s, _)| s)).collect()
            }
            _ => Vec::new(),
        };
        out.extend(names.into_iter().filter(|n| !n.is_empty()));
    }
    out
}

/// `usefixtures("a", "b")` and `request.getfixturevalue("a")`.
fn fixture_call(call: Node, text: &str, idx: &LineIndex, out: &mut PytestModule) {
    let Some(callee) = call.child_by_field_name("function") else { return };
    let callee_text = slice(callee, text);
    let kind = if callee_text == "usefixtures" || callee_text.ends_with(".usefixtures") {
        PytestFixtureUseKind::UseFixtures
    } else if callee.kind() == "attribute"
        && callee.child_by_field_name("attribute").is_some_and(|a| slice(a, text) == "getfixturevalue")
    {
        PytestFixtureUseKind::GetFixtureValue
    } else {
        return;
    };
    let Some(args) = call.child_by_field_name("arguments") else { return };
    let class = enclosing_class(call, text);
    let mut c = args.walk();
    for (i, arg) in args.named_children(&mut c).enumerate() {
        if kind == PytestFixtureUseKind::GetFixtureValue && i > 0 {
            break;
        }
        let Some((name, range)) = string_content(arg, text, idx) else { continue };
        out.slots.push(PytestFixtureSlot { range, class: class.clone() });
        if !name.is_empty() {
            out.uses.push(PytestFixtureUse {
                name,
                range,
                kind,
                class: class.clone(),
                in_fixture: None,
                body: Vec::new(),
                taken: Arc::from(Vec::<String>::new()),
            });
        }
    }
}

/// The top-level class a node is in, if any.
fn enclosing_class(node: Node, text: &str) -> Option<String> {
    let mut at = node.parent();
    let mut class = None;
    while let Some(n) = at {
        if n.kind() == "class_definition" {
            class = n.child_by_field_name("name").map(|c| text_of(c, text));
        }
        at = n.parent();
    }
    class
}

/// `pytest_plugins = "a"`, `= ["a", "b"]` or `= ("a",)`.
fn plugins(statement: Node, text: &str, idx: &LineIndex, out: &mut Vec<String>) {
    let Some(assign) = statement.named_child(0).filter(|n| n.kind() == "assignment") else { return };
    if assign.child_by_field_name("left").map(|l| slice(l, text)) != Some("pytest_plugins") {
        return;
    }
    let Some(right) = assign.child_by_field_name("right") else { return };
    match right.kind() {
        "string" => out.extend(string_content(right, text, idx).map(|(s, _)| s)),
        "list" | "tuple" => {
            let mut c = right.walk();
            out.extend(right.named_children(&mut c).filter_map(|e| string_content(e, text, idx).map(|(s, _)| s)));
        }
        _ => {}
    }
}

/// The content of a plain string literal and its range (between the quotes); none for
/// f-strings, byte strings and concatenations.
fn string_content(node: Node, text: &str, idx: &LineIndex) -> Option<(String, Range)> {
    if node.kind() != "string" {
        return None;
    }
    let mut c = node.walk();
    let parts: Vec<Node> = node.children(&mut c).collect();
    let start = parts.iter().find(|p| p.kind() == "string_start")?;
    let end = parts.iter().find(|p| p.kind() == "string_end")?;
    if slice(*start, text).chars().any(|ch| matches!(ch, 'f' | 'F' | 'b' | 'B')) {
        return None;
    }
    if parts.iter().any(|p| p.kind() == "interpolation" || p.kind() == "escape_sequence") {
        return None;
    }
    let (from, to) = (start.end_byte(), end.start_byte());
    Some((text.get(from..to)?.to_owned(), idx.range(from, to)))
}

fn slice<'a>(node: Node, text: &'a str) -> &'a str {
    text.get(node.byte_range()).unwrap_or_default()
}

fn text_of(node: Node, text: &str) -> String {
    slice(node, text).to_owned()
}

fn visit(cursor: &mut tree_sitter::TreeCursor, f: &mut impl FnMut(Node)) {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn module(src: &str) -> PytestModule {
        static S: std::sync::OnceLock<Syntax> = std::sync::OnceLock::new();
        S.get_or_init(Syntax::new).pytest_module(&LanguageId::new("python"), src)
    }

    fn names(m: &PytestModule) -> Vec<String> {
        m.fixtures
            .iter()
            .map(|f| format!("{}{}", f.class.as_deref().map(|c| format!("{c}.")).unwrap_or_default(), f.name))
            .collect()
    }

    fn uses(m: &PytestModule) -> Vec<String> {
        m.uses.iter().map(|u| format!("{:?} {}", u.kind, u.name)).collect()
    }

    const TEST_MODULE: &str = r#"import pytest
from pytest import fixture

pytest_plugins = ["pkg.fixtures", "other"]
pytestmark = pytest.mark.usefixtures("db")


@pytest.fixture
def tasks(tmp_path):
    return []


@fixture(scope="module", name="client")
def make_client(tasks, request):
    return request.getfixturevalue("server")


@pytest.mark.parametrize("title, expected", [("a", "a")])
def test_add(tasks, title, expected, monkeypatch, flag=False, *args):
    pass


def helper(tasks):
    pass


@pytest.mark.usefixtures("client", "")
class TestTasks:
    @pytest.fixture
    def tasks(self, tasks):
        return tasks

    def test_one(self, tasks: list, capsys):
        pass
"#;

    #[test]
    fn reads_definitions_uses_and_plugins() {
        let m = module(TEST_MODULE);
        assert_eq!(names(&m), ["tasks", "client", "TestTasks.tasks"]);
        assert_eq!(m.plugins, ["pkg.fixtures", "other"]);
        assert_eq!(
            uses(&m),
            [
                "Parameter tmp_path",
                "Parameter tasks",
                "Parameter request",
                "Parameter tasks",
                "Parameter monkeypatch",
                "Parameter tasks",
                "Parameter tasks",
                "Parameter capsys",
                "UseFixtures db",
                "GetFixtureValue server",
                "UseFixtures client",
            ]
        );
        // `name=` is found by its string; the overriding class fixture knows it overrides.
        let client = &m.fixtures[1];
        assert_eq!((client.selection.start.line, client.selection.start.col), (12, 31));
        let own = m.uses.iter().find(|u| u.class.as_deref() == Some("TestTasks") && u.in_fixture.is_some()).unwrap();
        assert_eq!(own.in_fixture.as_deref(), Some("tasks"));
        // The empty `usefixtures` string is still a place to complete.
        assert!(m.slots.iter().any(|s| s.range.start == s.range.end));
    }

    #[test]
    fn resolves_nearest_first_and_overrides_outward() {
        let m = module(TEST_MODULE);
        let conftest = module(
            "import pytest\n\n@pytest.fixture\ndef tasks():\n    return [1]\n\n@pytest.fixture\ndef db():\n    pass\n",
        );
        let builtins = module("from _pytest.fixtures import fixture\n\n@fixture\ndef tmp_path():\n    pass\n");
        let layers = [&m, &conftest, &builtins];
        // In the class: its own `tasks`; at module level: the module's.
        assert_eq!(resolve_fixture(&layers, "tasks", Some("TestTasks"), false), Some((0, 2)));
        assert_eq!(resolve_fixture(&layers, "tasks", None, false), Some((0, 0)));
        // The class fixture's `tasks` parameter: the module's; the module's own: conftest's.
        assert_eq!(resolve_fixture(&layers, "tasks", Some("TestTasks"), true), Some((0, 0)));
        assert_eq!(resolve_fixture(&layers, "tasks", None, true), Some((1, 0)));
        assert_eq!(resolve_fixture(&layers, "db", None, false), Some((1, 1)));
        assert_eq!(resolve_fixture(&layers, "tmp_path", None, false), Some((2, 0)));
        assert_eq!(resolve_fixture(&layers, "missing", None, false), None);
        // Completion: one entry per name, nearest first; another class's fixtures are hidden.
        let visible: Vec<&str> =
            visible_fixtures(&layers, None).iter().map(|&(l, f)| layers[l].fixtures[f].name.as_str()).collect();
        assert_eq!(visible, ["tasks", "client", "db", "tmp_path"]);
    }

    #[test]
    fn a_parameter_knows_its_reads_in_the_body() {
        let m = module("def test_a(tasks):\n    tasks.add(tasks=tasks)\n    other.tasks = len(tasks)\n");
        let u = &m.uses[0];
        let reads: Vec<(u32, u32)> = u.body.iter().map(|r| (r.start.line, r.start.col)).collect();
        assert_eq!(reads, [(1, 4), (1, 20), (2, 22)]);
        assert_eq!(m.definition_at(Pos::new(0, 6)), None);
    }

    #[test]
    fn a_nested_scope_that_rebinds_the_name_keeps_its_own() {
        let m = module(concat!(
            "def test_a(tasks, other=1):\n",
            "    done = [tasks for tasks in range(3)]\n",
            "    f = lambda tasks: tasks\n",
            "    def inner(tasks):\n",
            "        return tasks\n",
            "    def uses():\n",
            "        return tasks\n",
            "    return tasks\n",
        ));
        let u = &m.uses[0];
        let reads: Vec<u32> = u.body.iter().map(|r| r.start.line).collect();
        assert_eq!(reads, [6, 7]);
        assert_eq!(u.taken[..2], ["tasks", "other"]);
        // Rename from a read in the body finds its parameter.
        let (found, range) = m.use_or_read_at(Pos::new(7, 12)).unwrap();
        assert_eq!((found.name.as_str(), range.start.line), ("tasks", 7));
        assert!(m.use_or_read_at(Pos::new(4, 16)).is_none(), "the nested function's own `tasks`");
    }

    #[test]
    fn defaults_and_the_first_iterable_of_a_nested_scope_read_the_outer_name() {
        let m = module(concat!(
            "def test_a(tasks):\n",
            "    def inner(tasks=tasks):\n",
            "        return tasks\n",
            "    f = lambda tasks=tasks: tasks\n",
            "    return [tasks for tasks in tasks]\n",
        ));
        let reads: Vec<(u32, u32)> = m.uses[0].body.iter().map(|r| (r.start.line, r.start.col)).collect();
        assert_eq!(reads, [(1, 20), (3, 21), (4, 31)]);
        assert!(m.uses[0].taken.iter().any(|n| n == "inner") && m.uses[0].taken.iter().any(|n| n == "f"));
    }

    #[test]
    fn reads_imported_names() {
        let m = module("from tests.shared import item, other as alias\nfrom .local import *\nimport os\n");
        let imports: Vec<String> = m.imports.iter().map(|i| format!("{} {} {}", i.module, i.name, i.alias)).collect();
        assert_eq!(imports, ["tests.shared item item", "tests.shared other alias", ".local * *"]);
    }

    #[test]
    fn a_later_definition_replaces_an_earlier_one() {
        let m = module("import pytest\n\n@pytest.fixture\ndef a():\n    pass\n\n@pytest.fixture\ndef a():\n    pass\n");
        assert_eq!(resolve_fixture(&[&m], "a", None, false), Some((0, 1)));
    }

    #[test]
    fn finds_the_use_and_slot_at_a_position() {
        let m = module(TEST_MODULE);
        // `def test_add(tasks, …` is on line 18; the caret right after `tasks`.
        let at = m.use_at(Pos::new(18, 18)).unwrap();
        assert_eq!(at.name, "tasks");
        assert!(m.slot_at(Pos::new(18, 13)).is_some());
        assert!(m.use_at(Pos::new(22, 11)).is_none(), "a plain function's parameters are no fixtures");
    }

    #[test]
    fn the_call_walk_gate_matches_fixture_call_callees() {
        assert!(!has_fixture_calls("def test_a(tasks):\n    print(tasks)\n"));
        assert!(has_fixture_calls("pytest.mark.usefixtures('db')"));
        assert!(has_fixture_calls("request.getfixturevalue('server')"));
    }

    #[test]
    fn a_plain_module_runs_no_fixture_call_walk() {
        let src = "def test_a(tasks):\n    print(tasks)\n";
        assert!(!has_fixture_calls(src));
        let m = module(src);
        assert_eq!(uses(&m), ["Parameter tasks"]);
        // Only the parameter list is a slot: no call string was visited.
        assert_eq!(m.slots.len(), 1);
    }

    #[test]
    fn usefixtures_and_getfixturevalue_calls_are_extracted_with_slots() {
        let src = concat!(
            "import pytest\n",
            "@pytest.mark.usefixtures(\"db\")\n",
            "def test_a(request):\n",
            "    return request.getfixturevalue(\"server\")\n",
        );
        assert!(has_fixture_calls(src));
        let m = module(src);
        assert_eq!(uses(&m), ["Parameter request", "UseFixtures db", "GetFixtureValue server"]);
        assert_eq!(m.slots.len(), 3);
        assert_eq!((m.slots[1].range.start, m.slots[1].range.end), (Pos::new(1, 26), Pos::new(1, 28)));
        assert_eq!((m.slots[2].range.start, m.slots[2].range.end), (Pos::new(3, 36), Pos::new(3, 42)));
    }

    #[test]
    fn each_parameter_records_its_own_reads_in_one_body_walk() {
        let m = module(concat!("def test_a(tasks, db):\n", "    db.setup(tasks)\n", "    tasks.use(db)\n",));
        let reads =
            |i: usize| -> Vec<(u32, u32)> { m.uses[i].body.iter().map(|r| (r.start.line, r.start.col)).collect() };
        assert_eq!(reads(0), [(1, 13), (2, 4)]);
        assert_eq!(reads(1), [(1, 4), (2, 14)]);
        assert_eq!(m.uses[0].taken.as_ref(), ["tasks", "db"]);
        assert_eq!(m.uses[1].taken, m.uses[0].taken);
    }

    #[test]
    fn a_parameter_read_around_a_rebinding_scope_keeps_its_order() {
        let m = module(concat!(
            "def test_a(tasks):\n",
            "    tasks\n",
            "    items = [tasks for tasks in tasks]\n",
            "    tasks\n",
        ));
        let reads: Vec<(u32, u32)> = m.uses[0].body.iter().map(|r| (r.start.line, r.start.col)).collect();
        assert_eq!(reads, [(1, 4), (2, 32), (3, 4)]);
    }

    #[test]
    fn a_rebinding_default_reads_its_value_before_its_annotation() {
        let m =
            module(
                concat!("def test_a(tasks):\n", "    def inner(tasks: tasks = tasks):\n", "        return tasks\n",),
            );
        let reads: Vec<(u32, u32)> = m.uses[0].body.iter().map(|r| (r.start.line, r.start.col)).collect();
        assert_eq!(reads, [(1, 29), (1, 21)]);
    }

    #[test]
    fn visible_fixtures_keeps_the_last_definition_in_each_scope() {
        let m = module(concat!(
            "import pytest\n",
            "@pytest.fixture\n",
            "def db():\n",
            "    pass\n",
            "@pytest.fixture\n",
            "def client():\n",
            "    pass\n",
            "@pytest.fixture\n",
            "def db():\n",
            "    pass\n",
            "class TestA:\n",
            "    @pytest.fixture\n",
            "    def db(self):\n",
            "        pass\n",
            "    @pytest.fixture\n",
            "    def helper(self):\n",
            "        pass\n",
            "class TestB:\n",
            "    @pytest.fixture\n",
            "    def only_b(self):\n",
            "        pass\n",
        ));
        let names = |class: Option<&str>| -> Vec<String> {
            visible_fixtures(&[&m], class).iter().map(|&(_, f)| m.fixtures[f].name.clone()).collect()
        };
        assert_eq!(names(None), ["client", "db"]);
        assert_eq!(names(Some("TestA")), ["db", "helper", "client"]);
        assert_eq!(names(Some("TestB")), ["only_b", "client", "db"]);
        // The module's later `db` is the next one outward for an overriding class fixture.
        assert_eq!(resolve_fixture(&[&m], "db", Some("TestA"), true), Some((0, 2)));
        assert_eq!(resolve_fixture(&[&m], "db", None, false), Some((0, 2)));
    }
}

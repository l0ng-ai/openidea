//! Import updates (and module paths in import/patch call strings) for moved Python modules
//! and packages, which basedpyright leaves to the client (no `workspace/willRenameFiles`).
//! Works on dotted module names; the caller maps files to them from the project's roots.

use super::lines::LineIndex;
use crate::{LanguageId, Syntax};
use ide_core::TextEdit;
use tree_sitter::{Node, Tree};

impl Syntax {
    /// Edits that keep the imports of a Python `text` resolving after `moves` (old → new
    /// dotted names; a package covers its submodules). `package` is the package relative
    /// imports start from (`a.b` for `a/b/c.py` and `a/b/__init__.py`), `new_package` the
    /// same after the move.
    pub fn python_import_edits(
        &self,
        text: &str,
        package: &str,
        new_package: &str,
        moves: &[(String, String)],
    ) -> Vec<TextEdit> {
        self.analyze(&LanguageId::new("python"), text, |_, tree, text| {
            Some(Rewrite { text, idx: LineIndex::new(text), package, new_package, moves, edits: Vec::new() }.run(tree))
        })
        .unwrap_or_default()
    }

    /// Edits for module paths in string arguments of recognized import and patch calls after
    /// `moves` (old → new dotted names): `importlib.import_module`, `__import__`,
    /// `importlib.util.find_spec`, `unittest.mock.patch` (and `patch.object`) and
    /// `pytest.importorskip`.
    pub fn python_module_string_edits(&self, text: &str, moves: &[(String, String)]) -> Vec<TextEdit> {
        self.analyze(&LanguageId::new("python"), text, |_, tree, text| {
            let mut rw =
                Rewrite { text, idx: LineIndex::new(text), package: "", new_package: "", moves, edits: Vec::new() };
            let mut calls = Vec::new();
            collect(tree.root_node(), &mut |n| {
                if n.kind() == "call" {
                    calls.push(n);
                }
            });
            for call in calls {
                rw.call_string(call);
            }
            Some(rw.finish())
        })
        .unwrap_or_default()
    }
}

struct Rewrite<'a> {
    text: &'a str,
    idx: LineIndex<'a>,
    package: &'a str,
    new_package: &'a str,
    moves: &'a [(String, String)],
    edits: Vec<TextEdit>,
}

impl Rewrite<'_> {
    fn run(mut self, tree: &Tree) -> Vec<TextEdit> {
        let mut imports = Vec::new();
        let mut idents = Vec::new();
        let mut calls = Vec::new();
        collect(tree.root_node(), &mut |n| match n.kind() {
            "import_statement" | "import_from_statement" => imports.push(n),
            "identifier" if !inside_import(n) => idents.push(n),
            "call" => calls.push(n),
            _ => {}
        });
        for call in calls {
            self.call_string(call);
        }
        // Unaliased `import a.b` that change: (name node, old, new). They bind `a`, used as `a.b.x`.
        let mut dotted: Vec<(Node, String, String)> = Vec::new();
        let mut kept: Vec<String> = Vec::new();
        for node in imports {
            if node.kind() == "import_statement" {
                self.import(node, &mut dotted, &mut kept);
            } else {
                self.import_from(node);
            }
        }
        if dotted.is_empty() {
            return self.finish();
        }
        let root_of = |s: &str| s.split('.').next().unwrap_or_default().to_owned();
        let mut needed: Vec<(usize, String)> = Vec::new();
        for id in idents {
            let name = self.src(id);
            if !dotted.iter().any(|(_, old, _)| root_of(old) == name) || is_attribute_field(id) {
                continue;
            }
            // `a`, `a.b`, `a.b.x`: one edit per expression, on the longest prefix that moved.
            let mut spine = vec![id];
            while let Some(p) = spine
                .last()
                .and_then(|n| n.parent())
                .filter(|p| p.kind() == "attribute" && p.child_by_field_name("object") == spine.last().copied())
            {
                spine.push(p);
            }
            let key = |n: Node| self.src(n).chars().filter(|c| !c.is_whitespace()).collect::<String>();
            // ponytail: a bare `pkg` (no attribute) is never rewritten, it may be a parameter or a
            // local of the same name.
            if let Some((node, new)) =
                spine.iter().skip(1).rev().find_map(|&n| Some((n, map_module(&key(n), self.moves)?)))
            {
                self.edit(node, new);
                continue;
            }
            // A use the rewritten imports no longer bind (`pkg.helper()` after `import pkg.models` moved).
            if spine.len() < 2 {
                continue;
            }
            let used = key(*spine.last().unwrap_or(&id));
            for (i, (_, old, new)) in dotted.iter().enumerate() {
                let common: Vec<&str> = old
                    .split('.')
                    .zip(used.split('.'))
                    .take(old.split('.').count() - 1)
                    .take_while(|(a, b)| a == b)
                    .map(|(a, _)| a)
                    .collect();
                if common.is_empty() {
                    continue;
                }
                let prefix = common.join(".");
                let covered = |m: &String| *m == prefix || m.starts_with(&format!("{prefix}."));
                let gone = map_module(&prefix, self.moves).is_some();
                if !gone && !covered(new) && !kept.iter().any(covered) && !needed.contains(&(i, prefix.clone())) {
                    needed.push((i, prefix));
                }
            }
        }
        for (i, (node, _, new)) in dotted.iter().enumerate() {
            let extra: String = needed.iter().filter(|(j, _)| *j == i).map(|(_, p)| format!(", {p}")).collect();
            self.edits.push(TextEdit {
                range: self.idx.range(node.start_byte(), node.end_byte()),
                new_text: format!("{new}{extra}"),
            });
        }
        self.finish()
    }

    fn finish(mut self) -> Vec<TextEdit> {
        self.edits.sort_by_key(|e| (e.range.start.line, e.range.start.col));
        self.edits
    }

    fn src(&self, n: Node) -> &str {
        self.text.get(n.byte_range()).unwrap_or_default()
    }

    fn edit(&mut self, n: Node, new_text: String) {
        self.edits.push(TextEdit { range: self.idx.range(n.start_byte(), n.end_byte()), new_text });
    }

    /// Rewrites the module path in a string argument of a recognized import or patch call.
    fn call_string(&mut self, call: Node) {
        let Some(function) = call.child_by_field_name("function") else { return };
        let Some(callee) = dotted_name(function, self.text) else { return };
        let keywords = accepted_keywords(&callee);
        if keywords.is_empty() {
            return;
        }
        for arg in string_arguments(call, keywords, self.text) {
            self.rewrite_string_arg(arg);
        }
    }

    fn rewrite_string_arg(&mut self, node: Node) {
        let mut cursor = node.walk();
        let parts: Vec<Node> = node.children(&mut cursor).collect();
        if parts.iter().any(|p| p.kind() == "interpolation") {
            return;
        }
        let Some(start) = parts.iter().find(|p| p.kind() == "string_start").copied() else { return };
        let Some(end) = parts.iter().find(|p| p.kind() == "string_end").copied() else { return };
        let header = self.src(start);
        let quote_at = header.find(['\'', '"']).unwrap_or(header.len());
        let prefix = &header[..quote_at];
        if !prefix.chars().all(|c| matches!(c, 'r' | 'R' | 'u' | 'U')) {
            return;
        }
        let raw_mode = prefix.chars().any(|c| matches!(c, 'r' | 'R'));
        let (from, to) = (start.end_byte(), end.start_byte());
        let Some(content) = self.text.get(from..to) else { return };
        let Some(units) = decode_string_content(content, raw_mode) else { return };
        let value: String = units.iter().map(|(c, _, _)| *c).collect();
        if !valid_dotted_name(&value) {
            return;
        }
        let Some((old_len, new)) = map_module_prefix(&value, self.moves) else { return };
        let mut covered = 0usize;
        let mut end_offset = None;
        for (c, _, raw_end) in &units {
            covered += c.len_utf8();
            if covered == old_len {
                end_offset = Some(*raw_end);
                break;
            }
            if covered > old_len {
                return;
            }
        }
        let Some(end_offset) = end_offset else { return };
        let start_offset = units.first().map_or(0, |(_, raw_start, _)| *raw_start);
        if start_offset >= end_offset {
            return;
        }
        let range = self.idx.range(from + start_offset, from + end_offset);
        self.edits.push(TextEdit { range, new_text: new });
    }

    /// `import a.b`, `import a.b as c`.
    fn import<'t>(&mut self, node: Node<'t>, dotted: &mut Vec<(Node<'t>, String, String)>, kept: &mut Vec<String>) {
        let mut cursor = node.walk();
        for item in node.children_by_field_name("name", &mut cursor) {
            let (name, aliased) = match item.kind() {
                "aliased_import" => match item.child_by_field_name("name") {
                    Some(n) => (n, true),
                    None => continue,
                },
                _ => (item, false),
            };
            let old = self.src(name).to_owned();
            let Some(new) = map_module(&old, self.moves) else {
                if !aliased {
                    kept.push(old);
                }
                continue;
            };
            if aliased {
                self.edit(name, new);
            } else if old.contains('.') {
                dotted.push((name, old, new));
            } else {
                // The bound name stays, so the rest of the file needs no change.
                self.edit(name, format!("{new} as {old}"));
            }
        }
    }

    /// `from m import x`, `from .m import x as y`, `from . import m`.
    fn import_from(&mut self, node: Node) {
        let Some(module) = node.child_by_field_name("module_name") else { return };
        let relative = (module.kind() == "relative_import").then(|| {
            let mut cursor = module.walk();
            let dots = module
                .children(&mut cursor)
                .find(|c| c.kind() == "import_prefix")
                .map_or(0, |p| self.src(p).matches('.').count());
            let rest = module.child(1).filter(|c| c.kind() == "dotted_name").map_or("", |c| self.src(c));
            (dots, rest.to_owned())
        });
        let source = match &relative {
            Some((dots, rest)) => match resolve(*dots, rest, self.package) {
                Some(s) => s,
                None => return,
            },
            None => self.src(module).to_owned(),
        };
        let target = map_module(&source, self.moves).unwrap_or_else(|| source.clone());

        // Imported submodules that moved on their own (`from pkg import models`).
        let mut cursor = node.walk();
        let names: Vec<Node> = node.children_by_field_name("name", &mut cursor).collect();
        let mut moved: Vec<(Node, String, String, String)> = Vec::new(); // (item, parent, name, bound)
        for &item in &names {
            let (name, alias) = match item.kind() {
                "aliased_import" => (item.child_by_field_name("name"), item.child_by_field_name("alias")),
                _ => (Some(item), None),
            };
            let Some(name) = name else { continue };
            let n = self.src(name).to_owned();
            let full = join(&source, &n);
            let Some(new) = map_module(&full, self.moves) else { continue };
            if new == join(&target, &n) {
                continue;
            }
            let (parent, last) =
                new.rsplit_once('.').map_or((String::new(), new.clone()), |(p, l)| (p.into(), l.into()));
            let bound = alias.map_or(n, |a| self.src(a).to_owned());
            moved.push((item, parent, last, bound));
        }
        let as_name =
            |last: &str, bound: &str| if last == bound { last.to_owned() } else { format!("{last} as {bound}") };
        // Renamed inside the same package: only the name changes.
        let in_place: Vec<(Node, String)> =
            moved.iter().filter(|m| m.1 == target).map(|m| (m.0, as_name(&m.2, &m.3))).collect();
        moved.retain(|m| m.1 != target);
        let render = |module: &str, rw: &Self| match &relative {
            Some((dots, rest)) if resolve(*dots, rest, rw.new_package).as_deref() == Some(module) => None,
            Some(_) => Some(relative_to(module, rw.new_package).unwrap_or_else(|| module.to_owned())),
            None => Some(module.to_owned()),
        };

        let all_one_parent = !moved.is_empty()
            && moved.len() == names.len()
            && moved.iter().all(|m| m.1 == moved[0].1 && !m.1.is_empty());
        if all_one_parent {
            let parent = moved[0].1.clone();
            if let Some(m) = render(&parent, self).filter(|m| m != self.src(module)) {
                self.edit(module, m);
            }
            for (item, _, last, bound) in moved {
                let new = as_name(&last, &bound);
                if new != self.src(item) {
                    self.edit(item, new);
                }
            }
            return;
        }
        for (item, text) in &in_place {
            self.edit(*item, text.clone());
        }
        if moved.is_empty() {
            if let Some(m) = render(&target, self).filter(|m| m != self.src(module)) {
                self.edit(module, m);
            }
            return;
        }
        // Names imported from elsewhere now go to statements of their own, after this one (or
        // after `;` when the statement shares its line: `try: from a import b, c`).
        let line_start = self.text[..node.start_byte()].rfind('\n').map_or(0, |i| i + 1);
        let before = &self.text[line_start..node.start_byte()];
        let sep = if before.trim().is_empty() { format!("\n{before}") } else { "; ".to_owned() };
        let mut parents: Vec<&str> = Vec::new();
        for m in &moved {
            if !parents.contains(&m.1.as_str()) {
                parents.push(&m.1);
            }
        }
        let mut added: Vec<String> = Vec::new();
        for parent in parents {
            let items: Vec<String> = moved.iter().filter(|m| m.1 == parent).map(|m| as_name(&m.2, &m.3)).collect();
            added.push(if parent.is_empty() {
                format!("import {}", items.join(", "))
            } else {
                let from = render(parent, self).unwrap_or_else(|| self.src(module).to_owned());
                format!("from {from} import {}", items.join(", "))
            });
        }
        let is_moved = |n: &Node| moved.iter().any(|m| m.0 == *n);
        let Some(last_kept) = names.iter().rposition(|n| !is_moved(n)) else {
            self.edit(node, added.join(&sep));
            return;
        };
        if let Some(m) = render(&target, self).filter(|m| m != self.src(module)) {
            self.edit(module, m);
        }
        let mut trailing_done = false;
        for (i, item) in names.iter().enumerate().filter(|(_, n)| is_moved(n)) {
            let (start, end) = if let Some(line) = self.own_lines(*item) {
                line
            } else if i < last_kept {
                (item.start_byte(), names[i + 1].start_byte())
            } else if !trailing_done {
                trailing_done = true;
                (names[last_kept].end_byte(), names[names.len() - 1].end_byte())
            } else {
                continue;
            };
            self.edits.push(TextEdit { range: self.idx.range(start, end), new_text: String::new() });
        }
        let end = self.idx.pos(node.end_byte());
        self.edits.push(TextEdit {
            range: ide_core::Range { start: end, end },
            new_text: format!("{sep}{}", added.join(&sep)),
        });
    }

    /// The whole lines of an import list item that has them to itself (`    models,  # noqa`).
    fn own_lines(&self, item: Node) -> Option<(usize, usize)> {
        let start = self.text[..item.start_byte()].rfind('\n').map_or(0, |i| i + 1);
        if !self.text[start..item.start_byte()].trim().is_empty() {
            return None;
        }
        let end = self.text[item.end_byte()..].find('\n').map_or(self.text.len(), |i| item.end_byte() + i + 1);
        let rest = self.text[item.end_byte()..end].trim_start();
        let rest = rest.strip_prefix(',').unwrap_or(rest).trim();
        (rest.is_empty() || rest.starts_with('#')).then_some((start, end))
    }
}

fn collect<'t>(node: Node<'t>, f: &mut impl FnMut(Node<'t>)) {
    f(node);
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        collect(child, f);
    }
}

fn inside_import(mut n: Node) -> bool {
    while let Some(p) = n.parent() {
        if matches!(p.kind(), "import_statement" | "import_from_statement" | "future_import_statement") {
            return true;
        }
        n = p;
    }
    false
}

/// `x` in `obj.x`.
fn is_attribute_field(n: Node) -> bool {
    n.parent().is_some_and(|p| p.kind() == "attribute" && p.child_by_field_name("attribute") == Some(n))
}

/// The dotted name of an identifier or attribute chain (`unittest.mock.patch`).
fn dotted_name(node: Node, text: &str) -> Option<String> {
    match node.kind() {
        "identifier" => text.get(node.byte_range()).map(str::to_owned),
        "attribute" => {
            let object = node.child_by_field_name("object")?;
            let attribute = node.child_by_field_name("attribute")?;
            Some(format!("{}.{}", dotted_name(object, text)?, text.get(attribute.byte_range())?))
        }
        _ => None,
    }
}

/// The keyword argument names that carry a module path for a recognized call, empty otherwise.
fn accepted_keywords(callee: &str) -> &'static [&'static str] {
    match callee {
        "importlib.import_module" | "importlib.util.find_spec" => &["name", "package"],
        "__import__" => &["name"],
        "pytest.importorskip" => &["modname"],
        "unittest.mock.patch"
        | "mock.patch"
        | "patch"
        | "unittest.mock.patch.object"
        | "mock.patch.object"
        | "patch.object" => &["target"],
        _ => &[],
    }
}

/// The string arguments of a recognized call: its first positional argument and any keyword
/// argument that names a module path.
fn string_arguments<'t>(call: Node<'t>, keywords: &[&str], text: &str) -> Vec<Node<'t>> {
    let mut found = Vec::new();
    let Some(args) = call.child_by_field_name("arguments") else { return found };
    let mut cursor = args.walk();
    let mut positional_seen = false;
    for arg in args.named_children(&mut cursor) {
        match arg.kind() {
            "comment" => {}
            "keyword_argument" => {
                let name = arg.child_by_field_name("name").and_then(|n| text.get(n.byte_range()));
                if let Some(name) = name
                    && keywords.contains(&name)
                    && let Some(value) = arg.child_by_field_name("value")
                    && value.kind() == "string"
                {
                    found.push(value);
                }
            }
            _ if !positional_seen => {
                positional_seen = true;
                if arg.kind() == "string" {
                    found.push(arg);
                }
            }
            _ => {}
        }
    }
    found
}

/// Each decoded character of a Python string literal's content with its byte range in `raw`.
/// `None` for escapes it doesn't decode (the literal is left alone).
fn decode_string_content(raw: &str, raw_mode: bool) -> Option<Vec<(char, usize, usize)>> {
    if raw_mode {
        return Some(raw.char_indices().map(|(i, c)| (c, i, i + c.len_utf8())).collect());
    }
    let mut out = Vec::new();
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < raw.len() {
        let ch = raw[i..].chars().next()?;
        if ch != '\\' {
            out.push((ch, i, i + ch.len_utf8()));
            i += ch.len_utf8();
            continue;
        }
        let start = i;
        i += 1;
        let escape = raw[i..].chars().next()?;
        match escape {
            '\n' => i += 1,
            '\r' => {
                i += 1;
                if i < raw.len() && bytes[i] == b'\n' {
                    i += 1;
                }
            }
            '\\' | '\'' | '"' => {
                out.push((escape, start, i + 1));
                i += 1;
            }
            'a' => {
                out.push(('\u{7}', start, i + 1));
                i += 1;
            }
            'b' => {
                out.push(('\u{8}', start, i + 1));
                i += 1;
            }
            'f' => {
                out.push(('\u{c}', start, i + 1));
                i += 1;
            }
            'n' => {
                out.push(('\n', start, i + 1));
                i += 1;
            }
            'r' => {
                out.push(('\r', start, i + 1));
                i += 1;
            }
            't' => {
                out.push(('\t', start, i + 1));
                i += 1;
            }
            'v' => {
                out.push(('\u{b}', start, i + 1));
                i += 1;
            }
            'x' => {
                let value = u32::from_str_radix(raw.get(i + 1..i + 3)?, 16).ok()?;
                out.push((char::from_u32(value)?, start, i + 3));
                i += 3;
            }
            'u' => {
                let value = u32::from_str_radix(raw.get(i + 1..i + 5)?, 16).ok()?;
                out.push((char::from_u32(value)?, start, i + 5));
                i += 5;
            }
            'U' => {
                let value = u32::from_str_radix(raw.get(i + 1..i + 9)?, 16).ok()?;
                out.push((char::from_u32(value)?, start, i + 9));
                i += 9;
            }
            '0'..='7' => {
                let mut end = i;
                let mut value = 0u32;
                while end < raw.len() && end < i + 3 && matches!(bytes[end], b'0'..=b'7') {
                    value = value * 8 + u32::from(bytes[end] - b'0');
                    end += 1;
                }
                out.push((char::from_u32(value)?, start, end));
                i = end;
            }
            _ => return None,
        }
    }
    Some(out)
}

fn valid_dotted_name(value: &str) -> bool {
    !value.is_empty()
        && value.split('.').all(|segment| {
            let mut chars = segment.chars();
            chars.next().is_some_and(|c| c == '_' || c.is_alphabetic())
                && chars.all(|c| c == '_' || c.is_alphanumeric())
        })
}

fn join(a: &str, b: &str) -> String {
    match (a.is_empty(), b.is_empty()) {
        (true, _) => b.to_owned(),
        (_, true) => a.to_owned(),
        _ => format!("{a}.{b}"),
    }
}

/// `name` after `moves` (the longest moved prefix wins), if it changed.
fn map_module(name: &str, moves: &[(String, String)]) -> Option<String> {
    map_module_prefix(name, moves).map(|(old_len, new)| format!("{new}{}", &name[old_len..]))
}

/// The byte length of the moved prefix of `name` and its replacement (the longest moved prefix
/// wins), if it changed.
fn map_module_prefix(name: &str, moves: &[(String, String)]) -> Option<(usize, String)> {
    moves
        .iter()
        .filter(|(from, _)| name == from || name.strip_prefix(from.as_str()).is_some_and(|r| r.starts_with('.')))
        .max_by_key(|(from, _)| from.len())
        .filter(|(from, to)| to != from)
        .map(|(from, to)| (from.len(), to.clone()))
}

/// The absolute module `from <dots><rest> import` names inside `package`.
fn resolve(dots: usize, rest: &str, package: &str) -> Option<String> {
    let segs: Vec<&str> = package.split('.').filter(|s| !s.is_empty()).collect();
    let keep = segs.len().checked_sub(dots.checked_sub(1)?)?;
    if keep == 0 {
        return None;
    }
    Some(join(&segs[..keep].join("."), rest))
}

/// The shortest relative form of `module` from `package`, if they share a top-level package.
fn relative_to(module: &str, package: &str) -> Option<String> {
    let segs: Vec<&str> = package.split('.').filter(|s| !s.is_empty()).collect();
    (1..=segs.len()).find_map(|dots| {
        let base = segs[..segs.len() + 1 - dots].join(".");
        let rest = if module == base { "" } else { module.strip_prefix(&base)?.strip_prefix('.')? };
        Some(format!("{}{rest}", ".".repeat(dots)))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::syntax::lines::byte_at;

    fn apply(text: &str, package: &str, new_package: &str, moves: &[(&str, &str)]) -> String {
        let moves: Vec<(String, String)> = moves.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
        let mut edits = Syntax::new().python_import_edits(text, package, new_package, &moves);
        edits.sort_by_key(|e| std::cmp::Reverse((e.range.start.line, e.range.start.col)));
        // Like `ide-text`, which rejects a set of overlapping edits.
        for w in edits.windows(2) {
            let (later, earlier) = (&w[0].range, &w[1].range);
            assert!((earlier.end.line, earlier.end.col) <= (later.start.line, later.start.col), "overlap: {edits:?}");
        }
        let mut out = text.to_owned();
        for e in edits {
            let (s, t) = (byte_at(&out, e.range.start).unwrap(), byte_at(&out, e.range.end).unwrap());
            out.replace_range(s..t, &e.new_text);
        }
        out
    }

    const RENAME: &[(&str, &str)] = &[("pkg.models", "pkg.domain")];

    #[test]
    fn absolute_imports() {
        let src = "import pkg.models\nimport pkg.models as m\nfrom pkg.models import Task, Priority\nimport pkg.modelsx\n\nx = pkg.models.Task()\ny = m.Task\n";
        assert_eq!(
            apply(src, "app", "app", RENAME),
            "import pkg.domain\nimport pkg.domain as m\nfrom pkg.domain import Task, Priority\nimport pkg.modelsx\n\nx = pkg.domain.Task()\ny = m.Task\n"
        );
    }

    #[test]
    fn bound_names_keep_their_alias() {
        let src = "from pkg import models\nfrom pkg import models as mo, cli\nimport models\n";
        let moves = &[("pkg.models", "pkg.domain"), ("models", "domain")];
        assert_eq!(
            apply(src, "app", "app", moves),
            "from pkg import domain as models\nfrom pkg import domain as mo, cli\nimport domain as models\n"
        );
    }

    #[test]
    fn relative_imports() {
        let src = "from .models import Task\nfrom . import models\nfrom . import cli\n";
        assert_eq!(
            apply(src, "pkg", "pkg", RENAME),
            "from .domain import Task\nfrom . import domain as models\nfrom . import cli\n"
        );
        let src = "from ..models import Task\nfrom .. import models, cli\n";
        assert_eq!(
            apply(src, "pkg.sub", "pkg.sub", RENAME),
            "from ..domain import Task\nfrom .. import domain as models, cli\n"
        );
    }

    #[test]
    fn module_moved_to_another_package() {
        let moves = &[("pkg.models", "core.models")];
        assert_eq!(apply("from .models import Task\n", "pkg", "pkg", moves), "from core.models import Task\n");
        assert_eq!(apply("from pkg import models\n", "app", "app", moves), "from core import models\n");
        assert_eq!(
            apply("def f():\n    from pkg import cli, models\n", "app", "app", moves),
            "def f():\n    from pkg import cli\n    from core import models\n"
        );
        let moves = &[("pkg.models", "core.models"), ("pkg.cli", "pkg.main"), ("pkg.util", "util")];
        assert_eq!(
            apply("from pkg import cli, models, util, other\n", "app", "app", moves),
            "from pkg import main as cli, other\nfrom core import models\nimport util\n"
        );
        assert_eq!(
            apply("from . import models\n", "pkg.sub", "pkg.sub", &[("pkg.sub.models", "pkg.models")]),
            "from .. import models\n"
        );
    }

    #[test]
    fn the_moved_file_keeps_its_relative_imports_resolving() {
        // pkg/cli.py → other/cli.py: `.models` (pkg.models) did not move.
        let moves = &[("pkg.cli", "other.cli")];
        assert_eq!(apply("from .models import Task\n", "pkg", "other", moves), "from pkg.models import Task\n");
        // pkg/sub/cli.py → pkg/cli.py
        let moves = &[("pkg.sub.cli", "pkg.cli")];
        assert_eq!(apply("from ..models import Task\n", "pkg.sub", "pkg", moves), "from .models import Task\n");
    }

    #[test]
    fn package_moves() {
        let moves = &[("pkg", "lib.pkg")];
        let src =
            "import pkg\nimport pkg.models\nfrom pkg.models import Task\nfrom pkg import models\n\npkg.models.Task()\n";
        assert_eq!(
            apply(src, "", "", moves),
            "import lib.pkg as pkg\nimport lib.pkg.models\nfrom lib.pkg.models import Task\nfrom lib.pkg import models\n\nlib.pkg.models.Task()\n"
        );
        // Inside the moved package, relative imports still resolve.
        assert_eq!(
            apply("from .models import Task\nfrom . import cli\n", "pkg", "lib.pkg", moves),
            "from .models import Task\nfrom . import cli\n"
        );
        // Absolute self-imports follow it.
        assert_eq!(
            apply("from pkg.models import Task\n", "pkg", "lib.pkg", moves),
            "from lib.pkg.models import Task\n"
        );
    }

    #[test]
    fn unrelated_imports_are_untouched() {
        let src = "from __future__ import annotations\nimport os\nfrom datetime import date\nfrom pkgx import models\nfrom . import *\n";
        assert_eq!(apply(src, "pkg", "pkg", RENAME), src);
    }

    #[test]
    fn nested_chains_get_one_edit() {
        let src = "import pkg.models\nimport pkg.models.sub\npkg.models.sub.f()\npkg.models.g()\n";
        assert_eq!(
            apply(src, "", "", &[("pkg", "lib.pkg")]),
            "import lib.pkg.models\nimport lib.pkg.models.sub\nlib.pkg.models.sub.f()\nlib.pkg.models.g()\n"
        );
    }

    #[test]
    fn other_uses_of_the_old_prefix_keep_their_binding() {
        let moves = &[("pkg.models", "core.models")];
        assert_eq!(
            apply("import pkg.models\n\npkg.models.Task()\npkg.helper()\n", "", "", moves),
            "import core.models, pkg\n\ncore.models.Task()\npkg.helper()\n"
        );
        let moves = &[("a.b.c", "a.x.c")];
        assert_eq!(
            apply("import a.b.c\na.b.c.f()\na.b.g()\n", "", "", moves),
            "import a.x.c, a.b\na.x.c.f()\na.b.g()\n"
        );
        // Inside a moved package the other uses follow it.
        assert_eq!(
            apply("import pkg.models\npkg.helper()\n", "", "", &[("pkg", "lib.pkg")]),
            "import lib.pkg.models\nlib.pkg.helper()\n"
        );
    }

    #[test]
    fn bare_names_are_left_alone() {
        let src = "import pkg.models\ndef f(pkg):\n    return pkg.models.x\n";
        assert_eq!(
            apply(src, "", "", &[("pkg", "lib.pkg")]),
            "import lib.pkg.models\ndef f(pkg):\n    return lib.pkg.models.x\n"
        );
    }

    #[test]
    fn strings_in_recognized_calls_follow_a_module_move() {
        let src = r#"import importlib
import importlib.util
import pytest
import unittest.mock
from unittest import mock

importlib.import_module("pkg.models")
importlib.import_module(name='pkg.models.sub')
importlib.import_module(".sub", package="pkg.models")
__import__("pkg.models")
importlib.util.find_spec('pkg.models')
pytest.importorskip("pkg.models")
unittest.mock.patch("pkg.models.Task")
mock.patch('pkg.models.Task')
patch("pkg.models.Task")
mock.patch.object("pkg.models.Task", "run")
patch.object("pkg.models", "run")
"#;
        assert_eq!(
            apply(src, "app", "app", RENAME),
            r#"import importlib
import importlib.util
import pytest
import unittest.mock
from unittest import mock

importlib.import_module("pkg.domain")
importlib.import_module(name='pkg.domain.sub')
importlib.import_module(".sub", package="pkg.domain")
__import__("pkg.domain")
importlib.util.find_spec('pkg.domain')
pytest.importorskip("pkg.domain")
unittest.mock.patch("pkg.domain.Task")
mock.patch('pkg.domain.Task')
patch("pkg.domain.Task")
mock.patch.object("pkg.domain.Task", "run")
patch.object("pkg.domain", "run")
"#
        );
    }

    #[test]
    fn strings_that_do_not_name_the_moved_module_are_untouched() {
        let src = r#"import importlib
import importlib.util
from unittest import mock

NAME = "pkg.models.Task"
LOG = "importing pkg.models"
mock.patch("pkg.domain.Task")
mock.patch("pkg.modelsx.Task")
mock.patch("pkg.models_extra")
mock.patch("pkg.models.Task()")
mock.patch(f"pkg.models.{NAME}")
mock.patch(b"pkg.models.Task")
other("pkg.models.Task")
obj.patch("pkg.models.Task")
importlib.import_module(".models")
importlib.import_module(".sub", package="pkg.modelsx")
"#;
        assert_eq!(apply(src, "app", "app", RENAME), src);
    }

    #[test]
    fn symbol_moves_update_paths_in_recognized_strings() {
        let moves = &[("pkg.models.Task", "pkg.tasks.Task")];
        let src = r#"from pkg.models import Task
import importlib
from unittest import mock

@mock.patch("pkg.models.Task")
def test_task(task):
    mod = importlib.import_module("pkg.models")
    return mock.patch.object('pkg.models.Task', 'run'), mock.patch("pkg.models.Task.method")
"#;
        assert_eq!(
            apply(src, "app", "app", moves),
            r#"from pkg.tasks import Task
import importlib
from unittest import mock

@mock.patch("pkg.tasks.Task")
def test_task(task):
    mod = importlib.import_module("pkg.models")
    return mock.patch.object('pkg.tasks.Task', 'run'), mock.patch("pkg.tasks.Task.method")
"#
        );
    }

    #[test]
    fn string_quotes_prefixes_and_escapes_are_preserved() {
        let src = r#"from unittest import mock

mock.patch('pkg.models.Task')
mock.patch(u"pkg.models.Task")
mock.patch(r'pkg.models.Task')
mock.patch("""pkg.models.Task""")
mock.patch('pkg.models.Task\x2epatch')
mock.patch("pkg\x2emodels.Task")
mock.patch("pkg.models\u002eTask")
"#;
        assert_eq!(
            apply(src, "app", "app", RENAME),
            r#"from unittest import mock

mock.patch('pkg.domain.Task')
mock.patch(u"pkg.domain.Task")
mock.patch(r'pkg.domain.Task')
mock.patch("""pkg.domain.Task""")
mock.patch('pkg.domain.Task\x2epatch')
mock.patch("pkg.domain.Task")
mock.patch("pkg.domain\u002eTask")
"#
        );
    }

    #[test]
    fn package_moves_update_nested_string_paths() {
        let src = r#"import importlib
from unittest import mock

mod = importlib.import_module("pkg.models.sub")
mock.patch("pkg.models.Task")
"#;
        assert_eq!(
            apply(src, "", "", &[("pkg", "lib.pkg")]),
            r#"import importlib
from unittest import mock

mod = importlib.import_module("lib.pkg.models.sub")
mock.patch("lib.pkg.models.Task")
"#
        );
    }

    #[test]
    fn split_statements_stay_valid() {
        let moves = &[("pkg.models", "core.models")];
        assert_eq!(
            apply("try: from pkg import cli, models\nexcept ImportError: pass\n", "", "", moves),
            "try: from pkg import cli; from core import models\nexcept ImportError: pass\n"
        );
        assert_eq!(
            apply("import os; from pkg import cli, models\n", "", "", moves),
            "import os; from pkg import cli; from core import models\n"
        );
        assert_eq!(
            apply("from pkg import (\n    models,  # noqa: F401\n    cli,  # used below\n)\n", "", "", moves),
            "from pkg import (\n    cli,  # used below\n)\nfrom core import models\n"
        );
        assert_eq!(
            apply("from pkg import (\n    cli,  # used below\n    models,\n)\n", "", "", moves),
            "from pkg import (\n    cli,  # used below\n)\nfrom core import models\n"
        );
    }

    #[test]
    fn helpers() {
        assert_eq!(resolve(1, "m", "a.b").as_deref(), Some("a.b.m"));
        assert_eq!(resolve(2, "", "a.b").as_deref(), Some("a"));
        assert_eq!(resolve(3, "m", "a.b"), None);
        assert_eq!(relative_to("a.b.m", "a.b").as_deref(), Some(".m"));
        assert_eq!(relative_to("a.c", "a.b").as_deref(), Some("..c"));
        assert_eq!(relative_to("x.c", "a.b"), None);
        assert_eq!(map_module("pkg.models.sub", RENAME_OWNED.as_slice()).as_deref(), Some("pkg.domain.sub"));
    }

    static RENAME_OWNED: std::sync::LazyLock<Vec<(String, String)>> =
        std::sync::LazyLock::new(|| vec![("pkg.models".into(), "pkg.domain".into())]);
}

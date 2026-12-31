//! Property names of JavaScript / TypeScript code, for strings that name one without a type
//! connecting the two (`['key1']` and `{ key1: 1 }`).

use super::lines::{LineIndex, byte_at};
use super::web::walk;
use super::{Syntax, parse};
use crate::{MAX_PARSE_BYTES, ScriptRegion};
use ide_core::{LanguageId, Pos, Range, SymbolKind};
use tree_sitter::Node;

/// A property or method an object literal, class, interface or object type declares.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PropertyKey {
    /// The name, without its quotes.
    pub range: Range,
    pub kind: SymbolKind,
    /// The variable, property, type or function the declaration is in.
    pub container: Option<String>,
}

impl Syntax {
    /// Languages [`Self::property_keys`] reads.
    pub const PROPERTY_KEY_LANGUAGES: [&str; 6] =
        ["javascript", "javascriptreact", "typescript", "typescriptreact", "vue", "svelte"];

    /// The text of the string literal at `pos` when it can name a property: not a property name
    /// itself, a module path, a CSS class or a string with escapes or substitutions.
    pub fn property_name_at(&self, lang: &LanguageId, text: &str, pos: Pos) -> Option<String> {
        let at = byte_at(text, pos)?;
        let region = self.scripts(lang, text).into_iter().find(|r| r.base <= at && at <= r.base + r.text.len())?;
        let tree = parse(&self.grammar(&region.language)?.language, &region.text, None)?;
        let (src, rel) = (region.text.as_str(), at - region.base);
        let literal = [rel, rel.saturating_sub(1)]
            .into_iter()
            .filter_map(|b| tree.root_node().descendant_for_byte_range(b, b))
            .find_map(|n| [Some(n), n.parent()].into_iter().flatten().find(|n| is_literal(*n)))?;
        let name = literal_text(literal, src)?;
        (!name.trim().is_empty() && !name.contains('\n') && names_property(literal, src)).then(|| name.to_owned())
    }

    /// Where `text` declares a property or method `name`, in document order.
    pub fn property_keys(&self, lang: &LanguageId, text: &str, name: &str) -> Vec<PropertyKey> {
        let mut out = Vec::new();
        let mut lines = None;
        for region in self.scripts(lang, text) {
            let Some(g) = self.grammar(&region.language) else { continue };
            let Some(tree) = parse(&g.language, &region.text, None) else { continue };
            let src = region.text.as_str();
            walk(tree.root_node(), &mut |n| {
                if let Some(key) = declared_key(n)
                    && let Some((from, to)) = key_span(key, src, name)
                {
                    let lines = lines.get_or_insert_with(|| LineIndex::new(text));
                    out.push(PropertyKey {
                        range: lines.range(region.base + from, region.base + to),
                        kind: key_kind(n),
                        container: container(n, src),
                    });
                }
                true
            });
        }
        out
    }

    /// The JS / TS code of `text`: all of it, or the `<script>` blocks of a component.
    fn scripts(&self, lang: &LanguageId, text: &str) -> Vec<ScriptRegion> {
        if !Self::PROPERTY_KEY_LANGUAGES.contains(&lang.as_str()) || text.len() > MAX_PARSE_BYTES {
            return Vec::new();
        }
        if self.web_grammar_name(lang).is_some() {
            return self.script_regions(lang, text);
        }
        vec![ScriptRegion { base: 0, language: lang.clone(), text: text.to_owned() }]
    }
}

fn text_of<'t>(n: Node, src: &'t str) -> &'t str {
    src.get(n.byte_range()).unwrap_or_default()
}

fn is_literal(n: Node) -> bool {
    n.is_named() && matches!(n.kind(), "string" | "template_string")
}

/// The content of a string literal without escapes or substitutions.
fn literal_text<'t>(literal: Node, src: &'t str) -> Option<&'t str> {
    let mut c = literal.walk();
    if literal.named_children(&mut c).any(|part| part.kind() != "string_fragment") {
        return None;
    }
    let (from, to) = inner_span(literal)?;
    src.get(from..to)
}

/// The bytes between a literal's quotes; `None` for an unterminated one.
fn inner_span(literal: Node) -> Option<(usize, usize)> {
    let (from, to) = (literal.start_byte() + 1, literal.end_byte().checked_sub(1)?);
    (from <= to && !literal.has_error()).then_some((from, to))
}

/// Whether the literal is a value that may name a property.
fn names_property(literal: Node, src: &str) -> bool {
    let Some(parent) = literal.parent() else { return false };
    match parent.kind() {
        "import_statement" | "export_statement" | "import_require_clause" | "module" | "ambient_declaration" => false,
        "computed_property_name" => false,
        "arguments" if parent.parent().is_some_and(|call| takes_module_path(call, src)) => false,
        _ => declared_key(parent) != Some(literal) && !in_class_attribute(literal, src),
    }
}

fn takes_module_path(call: Node, src: &str) -> bool {
    let Some(callee) = call.child_by_field_name("function") else { return false };
    // The grammar reads `await f<T>(x)` as a call of `await f`.
    match text_of(callee, src).trim_start_matches("await ") {
        "require" | "import" | "require.resolve" | "import.meta.resolve" => true,
        // `jest.mock('axios')`, `vi.importActual('axios')`
        name => name.split_once('.').is_some_and(|(object, method)| {
            matches!(object, "jest" | "vi" | "vitest")
                && (method.to_ascii_lowercase().ends_with("mock") || matches!(method, "requireActual" | "importActual"))
        }),
    }
}

/// Whether the literal is (part of) the classes of a JSX element, which stylesheets declare.
fn in_class_attribute(literal: Node, src: &str) -> bool {
    let mut at = literal.parent();
    while let Some(n) = at {
        match n.kind() {
            "jsx_attribute" => {
                return n.named_child(0).is_some_and(|n| matches!(text_of(n, src), "class" | "className"));
            }
            "statement_block" | "jsx_element" | "jsx_self_closing_element" => return false,
            _ => at = n.parent(),
        }
    }
    false
}

/// The name node of a property or method declaration.
fn declared_key(n: Node) -> Option<Node> {
    match n.kind() {
        "pair" => n.child_by_field_name("key"),
        "method_definition"
        | "method_signature"
        | "abstract_method_signature"
        | "property_signature"
        | "public_field_definition" => n.child_by_field_name("name"),
        "field_definition" => n.child_by_field_name("property"),
        "shorthand_property_identifier" => Some(n),
        // `constructor(private name: string)`
        "required_parameter" | "optional_parameter"
            if n.children(&mut n.walk())
                .any(|c| matches!(c.kind(), "accessibility_modifier" | "override_modifier" | "readonly")) =>
        {
            n.child_by_field_name("pattern")
        }
        _ => None,
    }
}

/// The byte range of `key`'s name when it is `name`.
fn key_span(key: Node, src: &str, name: &str) -> Option<(usize, usize)> {
    match key.kind() {
        "property_identifier" | "shorthand_property_identifier" | "identifier" => {
            (text_of(key, src) == name).then(|| (key.start_byte(), key.end_byte()))
        }
        "string" if literal_text(key, src) == Some(name) => inner_span(key),
        _ => None,
    }
}

fn key_kind(declaration: Node) -> SymbolKind {
    let method = match declaration.kind() {
        "method_definition" | "method_signature" | "abstract_method_signature" => true,
        _ => declaration
            .child_by_field_name("value")
            .is_some_and(|v| matches!(v.kind(), "arrow_function" | "function_expression" | "generator_function")),
    };
    if method { SymbolKind::Method } else { SymbolKind::Property }
}

/// The name of the closest declaration around `n`.
fn container(n: Node, src: &str) -> Option<String> {
    let mut at = n.parent();
    if matches!(n.kind(), "required_parameter" | "optional_parameter") {
        // The class's, not the constructor's.
        at = at.and_then(|parameters| parameters.parent()?.parent());
    }
    while let Some(n) = at {
        let name = match n.kind() {
            "pair" => n.child_by_field_name("key"),
            "variable_declarator"
            | "class_declaration"
            | "abstract_class_declaration"
            | "class"
            | "interface_declaration"
            | "type_alias_declaration"
            | "function_declaration"
            | "generator_function_declaration"
            | "method_definition"
            | "public_field_definition" => n.child_by_field_name("name"),
            "field_definition" => n.child_by_field_name("property"),
            _ => None,
        };
        // A destructuring pattern or a computed key is no name.
        if let Some(name) = name
            && matches!(name.kind(), "identifier" | "type_identifier" | "property_identifier" | "string")
        {
            return if name.kind() == "string" { literal_text(name, src) } else { Some(text_of(name, src)) }
                .map(str::to_owned);
        }
        at = n.parent();
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(lang: &str, marked: &str) -> Option<String> {
        let offset = marked.find('|').unwrap();
        let text = marked.replacen('|', "", 1);
        let pos = LineIndex::new(&text).pos(offset);
        Syntax::new().property_name_at(&LanguageId::new(lang), &text, pos)
    }

    /// `line:col-col kind container` of every declaration of `name`.
    fn keys(lang: &str, text: &str, name: &str) -> Vec<String> {
        Syntax::new()
            .property_keys(&LanguageId::new(lang), text, name)
            .into_iter()
            .map(|k| {
                let (s, e) = (k.range.start, k.range.end);
                format!("{}:{}-{} {:?} {}", s.line, s.col, e.col, k.kind, k.container.as_deref().unwrap_or("-"))
            })
            .collect()
    }

    #[test]
    fn reads_the_string_at_the_caret() {
        for lang in ["javascript", "javascriptreact", "typescript", "typescriptreact"] {
            for marked in ["const ar = ['k|ey1'];", "const ar = ['|key1'];", "const ar = ['key1|'];", "f(\"key1\"|)"] {
                assert_eq!(at(lang, marked).as_deref(), Some("key1"), "{lang}: {marked}");
            }
        }
        assert_eq!(at("typescript", "f(`k|ey1`)").as_deref(), Some("key1"));
        assert_eq!(at("typescript", "f('é', 'content-t|ype')").as_deref(), Some("content-type"));
        assert_eq!(at("typescript", "const o = { a: 'k|ey1' }").as_deref(), Some("key1"));
        assert_eq!(at("typescriptreact", "<Field name=\"k|ey1\" />").as_deref(), Some("key1"));
        assert_eq!(at("vue", "<script>\nf('k|ey1')\n</script>\n").as_deref(), Some("key1"));
    }

    #[test]
    fn leaves_other_strings_alone() {
        for marked in [
            "const k|ey1 = 1;",
            "// 'k|ey1'",
            "f('')|",
            "f('|')",
            "f('  | ')",
            "f('a\\n|b')",
            "f(`a${b}|c`)",
            "const o = { 'k|ey1': 1 };",
            "const o = { ['k|ey1']: 1 };",
            "class A { 'k|ey1' = 1 }",
            "interface A { 'k|ey1': string }",
            "import x from 'k|ey1';",
            "import 'k|ey1';",
            "export * from 'k|ey1';",
            "const x = require('k|ey1');",
            "const x = await import('k|ey1');",
            "const x = import.meta.resolve('k|ey1');",
            "jest.mock('k|ey1', () => ({}));",
            "vi.doUnmock('k|ey1');",
            "const x = await vi.importActual<A>('k|ey1');",
            "declare module 'k|ey1' {}",
            "f('k|ey1",
        ] {
            assert_eq!(at("typescript", marked), None, "{marked}");
        }
        for marked in [
            "<div className=\"c|ard\" />",
            "<div className={on ? 'c|ard' : ''} />",
            "<div className={clsx('c|ard')}><b /></div>",
        ] {
            assert_eq!(at("typescriptreact", marked), None, "{marked}");
        }
        assert_eq!(at("typescriptreact", "<A className=\"a\"><B id={f('k|ey1')} /></A>").as_deref(), Some("key1"));
        assert_eq!(at("typescript", "vi.fn('k|ey1')").as_deref(), Some("key1"));
        assert_eq!(at("vue", "<template><a b=\"k|ey1\"/></template>"), None);
        assert_eq!(at("python", "f('k|ey1')"), None);
    }

    #[test]
    fn finds_declarations_of_every_form() {
        let text = "const ob = {\n  'key1': 1,\n  key1: () => 1,\n  nested: { \"key1\": 2 },\n  key1() {},\n};\n\
                    class A { key1 = 1; get key1() { return 1 } }\nconst s = { key1 };\n";
        let expected = [
            "1:3-7 Property ob",
            "2:2-6 Method ob",
            "3:13-17 Property nested",
            "4:2-6 Method ob",
            "6:10-14 Property A",
            "6:24-28 Method A",
            "7:12-16 Property s",
        ];
        for lang in ["javascript", "typescript", "typescriptreact"] {
            assert_eq!(keys(lang, text, "key1"), expected, "{lang}");
        }
        assert_eq!(
            keys(
                "typescript",
                "interface I { key1: string; key1(): void }\ntype T = { 'key1'?: 1 };\nabstract class B { abstract key1(): void }",
                "key1"
            ),
            ["0:14-18 Property I", "0:28-32 Method I", "1:12-16 Property T", "2:28-32 Method B"]
        );
        assert_eq!(
            keys(
                "typescript",
                "class A { constructor(private key1: string) {} }\nclass B { constructor(readonly key1?: string) {} }\nclass C { constructor(key1: string) {} }",
                "key1"
            ),
            ["0:30-34 Property A", "1:31-35 Property B"]
        );
    }

    #[test]
    fn a_use_is_no_declaration() {
        let text = "const { key1, key1: b } = ob;\nob.key1 = ob['key1'];\nf('key1', key1);\nconst key1 = { [key1]: 1, key12: 1, Key1: 2 };\nfunction key1(key1) {}\nclass A { #key1 = 1 }\n";
        assert_eq!(keys("javascript", text, "key1"), Vec::<String>::new());
        assert_eq!(keys("typescript", text, "key1"), Vec::<String>::new());
    }

    #[test]
    fn columns_are_utf16_and_count_from_the_document() {
        assert_eq!(keys("javascript", "const é = { '😀': 1, key1: 1 };", "key1"), ["0:21-25 Property é"]);
        assert_eq!(
            keys(
                "vue",
                "<template/>\n<script lang=\"ts\">\nexport default { data: () => ({ key1: 1 }) }\n</script>\n",
                "key1"
            ),
            ["2:32-36 Property data"]
        );
    }
}

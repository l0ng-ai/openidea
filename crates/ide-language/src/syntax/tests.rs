use super::*;
use crate::FoldKind;
use ide_core::{OutlineItem, Pos, SymbolKind, TypeFlavor, Visibility};

fn syntax() -> &'static Syntax {
    static S: OnceLock<Syntax> = OnceLock::new();
    S.get_or_init(Syntax::new)
}

fn lang(id: &str) -> LanguageId {
    LanguageId::new(id)
}

/// Renders an outline as indented `Kind name` lines.
fn render(items: &[OutlineItem]) -> String {
    fn go(items: &[OutlineItem], depth: usize, out: &mut String) {
        for i in items {
            out.push_str(&format!("{:indent$}{:?} {}\n", "", i.kind, i.name, indent = depth * 2));
            go(&i.children, depth + 1, out);
        }
    }
    let mut out = String::new();
    go(items, 0, &mut out);
    out
}

fn check_outline(id: &str, src: &str, expected: &str) {
    let actual = render(&syntax().outline(&lang(id), src));
    let expected = expected.lines().map(str::trim_end).filter(|l| !l.trim().is_empty()).collect::<Vec<_>>();
    let base = expected.iter().map(|l| l.len() - l.trim_start().len()).min().unwrap_or(0);
    let expected: String = expected.iter().map(|l| format!("{}\n", &l[base..])).collect();
    assert_eq!(actual, expected, "outline for {id}:\n{actual}");
}

fn tags(id: &str, src: &str) -> Vec<(String, SymbolKind, Option<String>)> {
    syntax().tags(&lang(id), src).into_iter().map(|t| (t.name, t.kind, t.container)).collect()
}

fn has_tag(
    tags: &[(String, SymbolKind, Option<String>)],
    name: &str,
    kind: SymbolKind,
    container: Option<&str>,
) -> bool {
    tags.iter().any(|(n, k, c)| n == name && *k == kind && c.as_deref() == container)
}

fn folds(id: &str, src: &str) -> Vec<(u32, u32, FoldKind)> {
    syntax().folding(&lang(id), src).into_iter().map(|f| (f.start_line, f.end_line, f.kind)).collect()
}

#[test]
fn all_outline_queries_compile() {
    let mut errors = Vec::new();
    for g in &syntax().grammars {
        if let Err(e) = outline::OutlineQuery::new(&g.language, g.spec.outline) {
            errors.push(format!("{}: {e}", g.spec.name));
        }
    }
    assert!(errors.is_empty(), "{}", errors.join("\n"));
}

#[test]
fn every_grammar_parses_without_abi_errors() {
    for g in &syntax().grammars {
        assert!(parse(&g.language, "x", None).is_some(), "{} failed to parse", g.spec.name);
    }
}

#[test]
fn syntax_is_send_and_sync() {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<Syntax>();
}

#[test]
fn builtin_outline_covers_shaderlab_and_hlsl() {
    check_outline(
        "shaderlab",
        "Shader \"Game/Lit\" {\n  SubShader {\n    Pass { }\n  }\n}\n",
        "Module Game/Lit\n  Namespace SubShader\n    Namespace Pass\n",
    );
    check_outline("hlsl", "float4 vert(float3 p : POSITION) : SV_POSITION {\n  return 0;\n}\n", "Function vert\n");
}

#[test]
fn a_deeply_nested_file_has_an_outline_of_limited_depth() {
    fn measure(items: &[OutlineItem]) -> (usize, usize) {
        items
            .iter()
            .map(|i| measure(&i.children))
            .fold((0, 0), |(count, depth), (n, d)| (count + n + 1, depth.max(d + 1)))
    }
    let nested = 3000;
    let text = format!("{}{}", "mod a {\n".repeat(nested), "}\n".repeat(nested));
    let (count, depth) = measure(&syntax().outline(&lang("rust"), &text));
    assert_eq!((count, depth), (nested, 200));
}

#[test]
fn builtin_outline_covers_ui_toolkit() {
    check_outline("uss", ".button {\n  color: red;\n}\n#panel {\n}\n", "Class .button\nClass #panel\n");
    check_outline("uxml", "<ui:UXML>\n  <ui:Button name=\"go\" />\n</ui:UXML>\n", "Field ui:UXML\n  Field ui:Button\n");
}

#[test]
fn builtin_outline_covers_unity_yaml() {
    let src = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!1 &123456789\nGameObject:\n  m_ObjectHideFlags: 0\n  m_Name: \"Player\"\n  m_Component:\n  - component: {fileID: 987654321}\n--- !u!4 &987654321\nTransform:\n  m_GameObject: {fileID: 123456789}\n";
    check_outline(
        "unity-yaml",
        src,
        "
        Class GameObject
          Variable Player
        Class Transform
        ",
    );
    let items = syntax().outline(&lang("unity-yaml"), src);
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].detail.as_deref(), Some("!u!1 &123456789"));
    assert_eq!(items[1].detail.as_deref(), Some("!u!4 &987654321"));
    assert_eq!(items[0].selection_range, Range::new(Pos::new(3, 0), Pos::new(3, 10)));
    assert_eq!(items[0].children[0].selection_range, Range::new(Pos::new(5, 11), Pos::new(5, 17)));
    assert_eq!(items[0].range.start, Pos::new(2, 0));
    let last_line = src.lines().nth(7).unwrap().len() as u32;
    assert_eq!(items[0].range.end, Pos::new(7, last_line));
    assert!(items[1].children.is_empty());
}

#[test]
fn unity_yaml_respects_the_parse_limit() {
    let language = lang("unity-yaml");
    let mut src = String::from("--- !u!1 &1\nGameObject:\n  m_Name: Player\n");
    src.push_str(&" ".repeat(MAX_PARSE_BYTES));
    assert!(syntax().outline(&language, &src).is_empty());
    assert!(syntax().highlights(&language, &src).is_none());
}

#[test]
fn unity_yaml_handles_signed_anchors_and_utf16_names() {
    let src = "--- !u!114 &-987654321 stripped\r\nMonoBehaviour:\r\n  m_Name: \"Pilot 𐐀\"\r\n";
    let items = syntax().outline(&lang("unity-yaml"), src);
    assert_eq!(items[0].detail.as_deref(), Some("!u!114 &-987654321"));
    assert_eq!(items[0].children[0].selection_range, Range::new(Pos::new(2, 11), Pos::new(2, 19)));
}

#[test]
fn unity_yaml_highlights_and_outline_work_through_cache() {
    use ide_core::DocId;
    use std::sync::Arc;

    let src = "%YAML 1.1\n--- !u!1 &123456789\nGameObject:\n  m_Name: Player\n  m_Component: {fileID: 987654321}\n";
    let language = lang("unity-yaml");
    let id = DocId::next();
    let cache = SyntaxCache::new(Arc::new(Syntax::new()));
    cache.open(id, &language, 0);
    assert_eq!(cache.outline(id, &language, 0, src).as_ref(), &syntax().outline(&language, src));
    let expected = syntax().highlights(&language, src).unwrap();
    assert!(!expected.data.is_empty());
    assert_eq!(cache.highlights(id, &language, 0, src), expected);
}

#[test]
fn supports_resolves_language_ids_and_grammar_names() {
    let s = syntax();
    for id in ["rust", "typescriptreact", "javascriptreact", "shellscript", "jsonc", "terraform", "makefile", "tsx"] {
        assert!(s.supports(&lang(id)), "{id}");
    }
    assert!(!s.supports(&lang("plaintext")));
    assert!(s.outline(&lang("plaintext"), "hello").is_empty());
    assert!(s.folding(&lang("nope"), "a\nb").is_empty());
    assert!(!s.fingerprint().is_empty());
    assert!(s.has_symbols(&lang("rust")));
    assert!(!s.has_symbols(&lang("json")));
    assert!(!s.has_symbols(&lang("markdown")));
    assert!(!s.has_symbols(&lang("plaintext")));
}

#[test]
fn user_languages_map_onto_bundled_grammars() {
    let cfg: crate::LanguageConfig =
        toml::from_str("id = \"mylang\"\nname = \"Mine\"\ntree-sitter = \"rust\"\n").unwrap();
    let missing: crate::LanguageConfig =
        toml::from_str("id = \"other\"\nname = \"Other\"\ntree-sitter = \"no-such-grammar\"\n").unwrap();
    let s = Syntax::with_languages(&[cfg, missing]);
    assert!(s.supports(&lang("mylang")));
    assert!(!s.supports(&lang("other")));
    assert_eq!(s.tags(&lang("mylang"), "fn a() {}").len(), 1);
}

#[test]
fn parallel_use_from_many_threads() {
    let src = "fn a() {}\nstruct B { x: i32 }\n";
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                for _ in 0..50 {
                    assert_eq!(syntax().tags(&lang("rust"), src).len(), 3);
                    assert_eq!(syntax().tags(&lang("python"), "def f():\n  pass\n").len(), 1);
                }
            });
        }
    });
}

// ---- outlines per language ----

#[test]
fn outline_rust() {
    let src = r#"
use std::fmt;

pub struct Foo<T> {
    a: i32,
    pub b: T,
}

enum E { A, B(i32) }

trait Tr {
    fn req(&self);
    fn prov(&self) {}
}

impl<T> Foo<T> {
    pub fn new() -> Self { todo!() }
    fn inner() {
        fn nested() {}
    }
}

impl fmt::Display for Foo<i32> {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result { Ok(()) }
}

mod m {
    pub const K: u32 = 1;
    macro_rules! mac { () => {} }
    type Alias = u8;
}

fn main() {}
"#;
    check_outline(
        "rust",
        src,
        "
        Struct Foo
          Field a
          Field b
        Enum E
          EnumMember A
          EnumMember B
        Trait Tr
          Method req
          Method prov
        Namespace impl Foo<T>
          Method new
          Method inner
            Function nested
        Namespace impl fmt::Display for Foo<i32>
          Method fmt
        Module m
          Constant K
          Macro mac
          TypeAlias Alias
        Function main
        ",
    );
    let t = tags("rust", src);
    assert!(has_tag(&t, "new", SymbolKind::Method, Some("Foo")));
    assert!(has_tag(&t, "fmt", SymbolKind::Method, Some("Foo")));
    assert!(has_tag(&t, "nested", SymbolKind::Function, Some("inner")));
    assert!(has_tag(&t, "K", SymbolKind::Constant, Some("m")));
    assert!(!t.iter().any(|(n, _, _)| n.starts_with("impl")), "impl blocks are not symbols");
}

#[test]
fn outline_ranges_are_utf16() {
    let src = "/* 😀 é */ fn café() {}\n";
    let items = syntax().outline(&lang("rust"), src);
    assert_eq!(items.len(), 1);
    let item = &items[0];
    assert_eq!(item.name, "café");
    // "/* 😀 é */ " is 11 UTF-16 units (the emoji counts twice).
    assert_eq!(item.range.start, Pos::new(0, 11));
    assert_eq!(item.selection_range.start, Pos::new(0, 14));
    assert_eq!(item.selection_range.end, Pos::new(0, 18));
    assert_eq!(item.range.end, Pos::new(0, 23));
}

#[test]
fn outline_typescript() {
    let src = r#"
import { a } from "a";
export interface Shape {
  area(): number;
  name: string;
}
export class Circle implements Shape {
  private r = 1;
  constructor(r: number) { this.r = r; }
  area(): number { return 3 * this.r; }
  handler = () => {};
}
enum Color { Red, Green = 2 }
type Id = string;
namespace NS { export function f() {} }
export function top(x: number): void {}
export const arrow = (y: string) => y;
const K = 1;
let v = 2;
"#;
    check_outline(
        "typescript",
        src,
        "
        Interface Shape
          Method area
          Property name
        Class Circle
          Field r
          Constructor constructor
          Method area
          Method handler
        Enum Color
          EnumMember Red
          EnumMember Green
        TypeAlias Id
        Namespace NS
          Function f
        Function top
        Function arrow
        Constant K
        Variable v
        ",
    );
    let t = tags("typescript", src);
    assert!(has_tag(&t, "area", SymbolKind::Method, Some("Circle")));
    assert!(has_tag(&t, "Circle", SymbolKind::Class, None));
}

#[test]
fn outline_tsx_and_jsx() {
    let src = "export function App() {\n  return <div className=\"x\">\n    <Child />\n  </div>;\n}\nclass Widget extends React.Component { render() { return <span/>; } }\n";
    let expected = "
        Function App
        Class Widget
          Method render
        ";
    check_outline("typescriptreact", src, expected);
    check_outline("javascriptreact", src, expected);
    assert!(folds("typescriptreact", src).contains(&(0, 4, FoldKind::Region)));
}

#[test]
fn outline_javascript() {
    check_outline(
        "javascript",
        r#"
class A extends B {
  #priv = 1;
  constructor() { super(); }
  static s() {}
}
function f(a, b) {}
function* gen() {}
const g = () => {};
module.exports.k = function () {};
var old = 1;
"#,
        "
        Class A
          Field #priv
          Constructor constructor
          Method s
        Function f
        Function gen
        Function g
        Function k
        Variable old
        ",
    );
}

#[test]
fn outline_python() {
    let src = r#"
import os

X = 1

class Foo(Base):
    attr = 2

    def __init__(self, a):
        self.a = a

    @property
    def p(self):
        return 1

    class Inner:
        pass

def top(a, b=1):
    def nested():
        pass
    return nested
"#;
    check_outline(
        "python",
        src,
        "
        Variable X
        Class Foo
          Field attr
          Constructor __init__
          Field a
          Method p
          Class Inner
        Function top
          Function nested
        ",
    );
    let t = tags("python", src);
    assert!(has_tag(&t, "p", SymbolKind::Method, Some("Foo")));
    assert!(has_tag(&t, "Inner", SymbolKind::Class, Some("Foo")));
}

#[test]
fn outline_python_type_aliases() {
    let src = "type Point = tuple[float, float]\ntype Pair[T] = tuple[T, T]\ntype _Internal = int\n";
    let items = syntax().outline(&lang("python"), src);
    assert_eq!(
        items.iter().map(|item| (item.kind, item.name.as_str())).collect::<Vec<_>>(),
        [(SymbolKind::TypeAlias, "Point"), (SymbolKind::TypeAlias, "Pair"), (SymbolKind::TypeAlias, "_Internal"),]
    );
    assert_eq!(items[0].selection_range, ide_core::Range::new(Pos::new(0, 5), Pos::new(0, 10)));
    assert_eq!(items[1].selection_range, ide_core::Range::new(Pos::new(1, 5), Pos::new(1, 9)));
    assert_eq!(items[2].visibility, Some(Visibility::Private));
    let t = tags("python", src);
    assert!(has_tag(&t, "Point", SymbolKind::TypeAlias, None));
    assert!(has_tag(&t, "Pair", SymbolKind::TypeAlias, None));
}

#[test]
fn outline_python_decorated_definitions_include_their_decorators() {
    let src = "@dataclass\nclass Task:\n    @property\n    def title(self):\n        return ''\n";
    let items = syntax().outline(&lang("python"), src);
    let task = &items[0];
    assert_eq!((task.kind, task.name.as_str()), (SymbolKind::Class, "Task"));
    assert_eq!(task.range.start, Pos::new(0, 0));
    assert_eq!(task.selection_range, ide_core::Range::new(Pos::new(1, 6), Pos::new(1, 10)));
    let title = &task.children[0];
    assert_eq!((title.kind, title.name.as_str()), (SymbolKind::Method, "title"));
    assert_eq!(title.range.start, Pos::new(2, 4));
    assert_eq!(title.selection_range, ide_core::Range::new(Pos::new(3, 8), Pos::new(3, 13)));
}

#[test]
fn outline_python_lists_attributes_assigned_on_self() {
    let src = "class Model:\n    def __init__(self, value):\n        self.value = value\n        self._hidden = 0\n        self.value = value + 1\n        other.value = 1\n        self.ready: bool = False\n\n    def reset(self):\n        pass\n\n    class Nested:\n        def load(self):\n            self.nested = 1\n";
    let items = syntax().outline(&lang("python"), src);
    let model = &items[0];
    let fields: Vec<(&str, u32)> = model
        .children
        .iter()
        .filter(|item| item.kind == SymbolKind::Field)
        .map(|item| (item.name.as_str(), item.selection_range.start.line))
        .collect();
    assert_eq!(fields, [("value", 2), ("_hidden", 3), ("ready", 6)]);
    let value = &model.children[1];
    assert_eq!(value.kind, SymbolKind::Field);
    assert_eq!(value.range, ide_core::Range::new(Pos::new(2, 8), Pos::new(2, 26)));
    assert_eq!(value.selection_range, ide_core::Range::new(Pos::new(2, 13), Pos::new(2, 18)));
    assert_eq!(value.visibility, None);
    assert_eq!(model.children[2].visibility, Some(Visibility::Private));

    let nested = model.children.iter().find(|item| item.name == "Nested").unwrap();
    let field = nested.children.iter().find(|item| item.name == "nested").unwrap();
    assert_eq!(field.kind, SymbolKind::Field);
    assert_eq!(field.selection_range.start.line, 13);
}

#[test]
fn outline_python_without_classes_keeps_utf16_ranges() {
    let src = "# 😀 é\ncafé = 1\n\ndef run(value):\n    total = value\n    return total\n";
    let items = syntax().outline(&lang("python"), src);
    assert_eq!(
        items.iter().map(|item| (item.kind, item.name.as_str())).collect::<Vec<_>>(),
        [(SymbolKind::Variable, "café"), (SymbolKind::Function, "run")]
    );
    let variable = &items[0];
    assert_eq!(variable.range, ide_core::Range::new(Pos::new(1, 0), Pos::new(1, 8)));
    assert_eq!(variable.selection_range, ide_core::Range::new(Pos::new(1, 0), Pos::new(1, 4)));
    let run = &items[1];
    assert_eq!(run.range.start, Pos::new(3, 0));
    assert_eq!(run.selection_range, ide_core::Range::new(Pos::new(3, 4), Pos::new(3, 7)));
    assert!(run.children.is_empty());
}

#[test]
fn outline_go() {
    let src = r#"package main

import (
	"fmt"
)

type Server struct {
	Addr string
}

type Handler interface {
	Serve(w int) error
}

func (s *Server) Start() error { return nil }

func main() {}

const Version = "1"
"#;
    check_outline(
        "go",
        src,
        "
        Package main
        Struct Server
          Field Addr
        Interface Handler
          Method Serve
        Method Start
        Function main
        Constant Version
        ",
    );
    let t = tags("go", src);
    assert!(has_tag(&t, "Start", SymbolKind::Method, Some("Server")));
    assert!(has_tag(&t, "main", SymbolKind::Function, None));
}

#[test]
fn outline_java() {
    check_outline(
        "java",
        r#"
package com.x;
import java.util.List;
public class A extends B {
    private static final int K = 1;
    public A(String n) { }
    public void go(int x) {}
    enum Inner { X, Y }
    interface I { void m(); }
    record R(int a) {}
}
"#,
        "
        Class A
          Field K
          Constructor A
          Method go
          Enum Inner
            EnumMember X
            EnumMember Y
          Interface I
            Method m
          Class R
        ",
    );
}

#[test]
fn outline_kotlin() {
    check_outline(
        "kotlin",
        r#"package com.example

import a.b.C

class Foo(val x: Int) : Bar {
  val y = 1
  fun go(a: Int): Int {
    return a
  }
  companion object {
    const val K = 1
  }
}

object Single {
  fun f() {}
}

interface I {
  fun m()
}

enum class Color {
  RED, GREEN
}

fun top() = 1
"#,
        "
        Class Foo
          Property y
          Method go
          Class companion
            Property K
        Class Single
          Method f
        Interface I
          Method m
        Enum Color
          EnumMember RED
          EnumMember GREEN
        Function top
        ",
    );
}

#[test]
fn kotlin_class_flavors_set_objects_annotations_and_abstract_classes_apart() {
    use ide_core::{SymbolKind as K, TypeFlavor as F};
    let src = r#"class Plain {}

object Single {
  fun f() {}
}

class Host {
  companion object Inner {
    val k = 1
  }
}

class Anon {
  companion object {
    val k = 1
  }
}

annotation class Tag

@Target(AnnotationTarget.CLASS)
annotation class Marker(val v: String = "")

abstract class Base {
  abstract fun run()
}

abstract class Impl2 : Base() {}

data class P(val x: Int)

enum class E { A }

interface I {
  fun m()
}
"#;
    let flavors = |items: &[OutlineItem]| {
        fn walk(items: &[OutlineItem], out: &mut Vec<(String, SymbolKind, Option<TypeFlavor>)>) {
            for i in items {
                out.push((i.name.clone(), i.kind, i.flavor));
                walk(&i.children, out);
            }
        }
        let mut out = Vec::new();
        walk(items, &mut out);
        out
    };
    let items = syntax().outline(&lang("kotlin"), src);
    let got = flavors(&items);
    let expect = |name: &str, kind: SymbolKind, flavor: Option<TypeFlavor>| {
        assert!(got.contains(&(name.to_owned(), kind, flavor)), "{name}: {kind:?} {flavor:?} in {got:?}");
    };
    expect("Plain", K::Class, None);
    expect("Single", K::Class, Some(F::Object));
    expect("Inner", K::Class, Some(F::Object));
    expect("companion", K::Class, Some(F::Object));
    expect("Host", K::Class, None);
    expect("Tag", K::Class, Some(F::Annotation));
    expect("Marker", K::Class, Some(F::Annotation));
    expect("Base", K::Class, Some(F::Abstract));
    expect("Impl2", K::Class, Some(F::Abstract));
    expect("P", K::Class, None);
    expect("E", K::Enum, None);
    expect("I", K::Interface, None);

    // The symbol index gets the same flavors.
    let tags = syntax().tags(&lang("kotlin"), src);
    let tag = |name: &str| tags.iter().find(|t| t.name == name).unwrap_or_else(|| panic!("tag {name}"));
    assert_eq!((tag("Single").kind, tag("Single").flavor), (K::Class, Some(F::Object)));
    assert_eq!((tag("Base").kind, tag("Base").flavor), (K::Class, Some(F::Abstract)));
    assert_eq!((tag("Plain").kind, tag("Plain").flavor), (K::Class, None));

    // A server that reports an object as a value keeps its own kinds for the rest.
    let mut lsp = items.clone();
    for i in &mut lsp {
        i.flavor = None;
        if i.name == "Single" {
            i.kind = K::Variable;
        }
    }
    crate::merge_flavors(&mut lsp, &items);
    let single = lsp.iter().find(|i| i.name == "Single").unwrap();
    assert_eq!((single.kind, single.flavor), (K::Class, Some(F::Object)));
    assert_eq!(lsp.iter().find(|i| i.name == "Plain").unwrap().flavor, None);
    assert_eq!(lsp.iter().find(|i| i.name == "Base").unwrap().flavor, Some(F::Abstract));
}

#[test]
fn merge_flavors_matches_the_identifier_whatever_the_server_reports() {
    use SymbolKind as K;
    use TypeFlavor as F;
    let src = "class Host {\n  companion object {}\n}\nannotation class Tag\nfun plain() {}\n";
    let items = syntax().outline(&lang("kotlin"), src);
    let mut lsp = items.clone();
    fn walk(items: &mut [OutlineItem]) {
        for i in items {
            i.flavor = None;
            match i.name.as_str() {
                "companion" => (i.name, i.kind) = ("Companion".into(), K::Variable),
                "Tag" => i.kind = K::Interface,
                _ => {}
            }
            walk(&mut i.children);
        }
    }
    walk(&mut lsp);
    crate::merge_flavors(&mut lsp, &items);
    let companion = &lsp[0].children[0];
    assert_eq!((companion.name.as_str(), companion.kind, companion.flavor), ("Companion", K::Class, Some(F::Object)));
    assert_eq!((lsp[1].kind, lsp[1].flavor), (K::Class, Some(F::Annotation)));
    assert_eq!((lsp[2].kind, lsp[2].flavor), (K::Function, None));

    let mut moved = lsp.clone();
    moved[1].selection_range.start.line += 5;
    moved[1].flavor = None;
    crate::merge_flavors(&mut moved, &items);
    assert_eq!(moved[1].flavor, None);
}

#[test]
fn outline_scala() {
    check_outline(
        "scala",
        r#"package foo
class Foo(x: Int) extends Bar {
  val y = 1
  def go(a: Int): Int = a
}
object Single { def f(): Unit = () }
trait Tr { def m(): Int }
enum Color { case Red, Green }
"#,
        "
        Package foo
        Class Foo
          Field y
          Method go
        Class Single
          Method f
        Trait Tr
          Method m
        Enum Color
          EnumMember Red
          EnumMember Green
        ",
    );
}

#[test]
fn outline_c() {
    let src = "#include <stdio.h>\n#define MAX 10\nstruct point { int x; int *y; };\ntypedef struct point point_t;\nenum color { RED };\nint add(int a, int b);\nint add(int a, int b) {\n  return a + b;\n}\nchar *name(void) { return 0; }\n";
    check_outline(
        "c",
        src,
        "
        Macro MAX
        Struct point
          Field x
          Field y
        TypeAlias point_t
        Enum color
          EnumMember RED
        Function add
        Function add
        Function name
        ",
    );
}

#[test]
fn c_tags_distinguish_prototypes_from_definitions() {
    let src = "int add(int a, int b);\nint add(int a, int b) { return a + b; }\n\
               #ifndef MIN_H\n#define MIN_H\nstatic inline int min(int a, int b) { return a < b ? a : b; }\n#endif\n";
    let t = syntax().tags(&lang("c"), src);
    let definitions: Vec<bool> = t.iter().filter(|t| t.name == "add").map(|t| t.definition).collect();
    assert_eq!(definitions, [false, true]);
    let min = t.iter().find(|t| t.name == "min").expect("static inline min");
    assert!(min.definition, "a static inline function carries its body");
}

#[test]
fn outline_cpp() {
    let src = r#"#include <vector>
namespace app {
class Widget : public Base {
public:
    Widget();
    void draw() const;
    int size;
};
Widget::Widget() {}
void Widget::draw() const {}
}
int main() { return 0; }
"#;
    check_outline(
        "cpp",
        src,
        "
        Namespace app
          Class Widget
            Constructor Widget
            Method draw
            Field size
          Constructor Widget
          Method draw
        Function main
        ",
    );
    let t = tags("cpp", src);
    assert!(has_tag(&t, "draw", SymbolKind::Method, Some("Widget")));
    assert_eq!(t.iter().filter(|(n, k, _)| n == "draw" && *k == SymbolKind::Method).count(), 2);
}

#[test]
fn outline_objc() {
    let src = r#"#import <Foundation/Foundation.h>
#define MAX 10
@protocol Greeting <NSObject>
- (NSString *)greet;
@optional
@property (nonatomic) int level;
@end

@interface Person : NSObject <Greeting> {
    int _age;
}
@property (nonatomic, copy) NSString *name;
+ (instancetype)personWithName:(NSString *)name age:(int)age;
- (void)run;
@end

@interface Person (Extra)
- (void)extra;
@end

@implementation Person
#pragma mark - Lifecycle
+ (instancetype)personWithName:(NSString *)name age:(int)age {
    return nil;
}
- (void)run {
}
@end

static int helper(int x) { return x; }
"#;
    check_outline(
        "objective-c",
        src,
        "
        Macro MAX
        Interface Greeting
          Method greet
          Property level
        Class Person
          Field _age
          Property name
          Method personWithName:age:
          Method run
        Namespace Person
          Method extra
        Class Person
          Key Lifecycle
          Method personWithName:age:
          Method run
        Function helper
        ",
    );
    let t = tags("objective-c", src);
    assert!(has_tag(&t, "greet", SymbolKind::Method, Some("Greeting")));
    assert!(has_tag(&t, "personWithName:age:", SymbolKind::Method, Some("Person")));
    assert!(has_tag(&t, "extra", SymbolKind::Method, Some("Person")));
    assert!(has_tag(&t, "name", SymbolKind::Property, Some("Person")));
    assert!(!t.iter().any(|(n, _, _)| n == "Lifecycle"));
    let t = tags("objective-c", "@interface A\n@property (copy) void (^onTap)(int i);\n@end\n");
    assert!(has_tag(&t, "onTap", SymbolKind::Property, Some("A")), "{t:?}");
    // `@interface` / `@protocol` / `@implementation` ... `@end` fold like a braced body.
    let f = folds("objective-c", src);
    for range in [(2, 6), (8, 14), (16, 18), (20, 27), (22, 24)] {
        assert!(f.contains(&(range.0, range.1, FoldKind::Region)), "{range:?} not in {f:?}");
    }
}

#[test]
fn outline_objective_cpp_keeps_the_objc_structure() {
    // C++ declarations outside the ObjC blocks are lost to error recovery; the ObjC
    // classes and methods, which are why a file is `.mm`, stay.
    check_outline(
        "objective-cpp",
        r#"#import "Bridge.h"
#include <vector>
#include <string>

namespace engine {
class Renderer {
public:
    void draw(const std::vector<int> &xs);
};
}

@implementation Bridge {
    std::unique_ptr<engine::Renderer> _renderer;
}
- (instancetype)init {
    self = [super init];
    _renderer = std::make_unique<engine::Renderer>();
    return self;
}
- (void)drawValues:(NSArray<NSNumber *> *)values {
    std::vector<int> xs;
    for (NSNumber *n in values) { xs.push_back(n.intValue); }
    _renderer->draw(xs);
}
@end

static std::string helper() { return "x"; }
"#,
        "
        Class Bridge
          Method init
          Method drawValues:
        Function helper
        ",
    );
}

#[test]
fn outline_csharp() {
    check_outline(
        "csharp",
        r#"using System;
namespace Foo.Bar {
  public class C : B {
    private int x;
    public const int K = 1;
    public int P { get; set; }
    public C() {}
    public void Go(int a) {}
  }
  interface I { void M(); }
  enum E { A }
}
"#,
        "
        Namespace Foo.Bar
          Class C
            Field x
            Constant K
            Property P
            Constructor C
            Method Go
          Interface I
            Method M
          Enum E
            EnumMember A
        ",
    );
}

#[test]
fn outline_swift() {
    check_outline(
        "swift",
        r#"import Foundation
class Foo: Bar {
  var x: Int = 1
  init(x: Int) { self.x = x }
  func go(a: Int) -> Int { return a }
}
struct S { let y: Int }
protocol P { func m() }
extension Foo: P { func m() {} }
func top() {}
"#,
        "
        Class Foo
          Property x
          Constructor init
          Method go
        Struct S
          Property y
        Interface P
          Method m
        Namespace Foo
          Method m
        Function top
        ",
    );
    let t = tags("swift", "extension Foo { func m() {} }\n");
    assert!(has_tag(&t, "m", SymbolKind::Method, Some("Foo")));
}

#[test]
fn outline_ruby() {
    check_outline(
        "ruby",
        r#"module Billing
  class Invoice < Base
    attr_accessor :total
    VERSION = "1"
    def initialize(total)
      @total = total
    end
    def self.build
    end
  end
end
"#,
        "
        Module Billing
          Class Invoice
            Property total
            Constant VERSION
            Constructor initialize
            Method build
        ",
    );
}

#[test]
fn outline_php() {
    check_outline(
        "php",
        r#"<?php
namespace App;
class Foo extends Bar {
  const K = 1;
  private int $x = 1;
  public function __construct() {}
  public function go(int $a): int { return $a; }
}
interface I { function m(); }
trait T { function t() {} }
function top() {}
"#,
        "
        Namespace App
        Class Foo
          Constant K
          Property $x
          Constructor __construct
          Method go
        Interface I
          Method m
        Trait T
          Method t
        Function top
        ",
    );
}

#[test]
fn outline_lua() {
    let src =
        "local M = {}\nfunction M.go(a) return a end\nfunction M:method() end\nlocal function priv() end\nreturn M\n";
    check_outline(
        "lua",
        src,
        "
        Variable M
        Function go
        Method method
        Function priv
        ",
    );
    let t = tags("lua", src);
    assert!(has_tag(&t, "go", SymbolKind::Function, Some("M")));
}

#[test]
fn outline_bash() {
    check_outline(
        "shellscript",
        "#!/bin/bash\nNAME=foo\nbuild() {\n  echo hi\n}\nfunction deploy {\n  echo x\n}\n",
        "
        Variable NAME
        Function build
        Function deploy
        ",
    );
}

#[test]
fn outline_data_formats_are_outline_only() {
    let json = "{\n  \"name\": \"x\",\n  \"scripts\": {\n    \"build\": \"y\"\n  }\n}\n";
    check_outline(
        "json",
        json,
        "
        Key name
        Key scripts
          Key build
        ",
    );
    assert!(tags("json", json).is_empty());
    check_outline(
        "yaml",
        "on:\n  push:\n    branches: [main]\njobs:\n  build: {}\n",
        "
        Key on
          Key push
            Key branches
        Key jobs
          Key build
        ",
    );
    check_outline(
        "toml",
        "[package]\nname = \"x\"\n\n[[bin]]\nname = \"b\"\n",
        "
        Module package
          Key name
        Module bin
          Key name
        ",
    );
    check_outline(
        "markdown",
        "# Title\n\nIntro\n\n## A\n\ntext\n\n### Sub\n\n## B\n",
        "
        Key Title
          Key A
            Key Sub
          Key B
        ",
    );
    assert!(tags("markdown", "# Title\n").is_empty());
}

#[test]
fn outline_html_css_xml() {
    check_outline(
        "html",
        "<html>\n<body>\n  <div id=\"main\"><p>hi</p></div>\n  <script>let a = 1;</script>\n</body>\n</html>\n",
        "
        Field html
          Field body
            Field div
            Field script
              Variable a
        ",
    );
    check_outline(
        "css",
        ":root {\n  --accent: #fff;\n}\n.a, .b > c { color: red; }\n@media (max-width: 10px) {\n  .x { y: 1 }\n}\n",
        "
        Class :root
          Variable --accent
        Class .a, .b > c
        Namespace @media
          Class .x
        ",
    );
    check_outline(
        "xml",
        "<?xml version=\"1.0\"?>\n<project>\n  <dependencies>\n    <dependency/>\n  </dependencies>\n</project>\n",
        "
        Field project
          Field dependencies
            Field dependency
        ",
    );
}

#[test]
fn outline_more_languages() {
    check_outline(
        "dart",
        "class Foo {\n  int x = 1;\n  Foo(this.x);\n  int go(int a) { return a; }\n}\nvoid top() {}\n",
        "
        Class Foo
          Field x
          Constructor Foo
          Method go
        Function top
        ",
    );
    check_outline(
        "zig",
        "pub const Foo = struct {\n    x: i32,\n    pub fn go(self: Foo) i32 { return self.x; }\n};\nfn top() void {}\ntest \"basic\" {}\n",
        "
        Struct Foo
          Field x
          Method go
        Function top
        Function basic
        ",
    );
    check_outline(
        "odin",
        concat!(
            "package demo\n",
            "import \"core:fmt\"\n",
            "Vec :: struct {\n    x, y: f32,\n}\n",
            "Shape :: enum {\n    Circle,\n    Square = 2,\n}\n",
            "Value :: union {\n    int,\n    f32,\n}\n",
            "MAX :: 10\n",
            "counter: int\n",
            "@(private)\n",
            "length :: proc(v: Vec) -> f32 {\n    helper :: proc() {}\n    return v.x\n}\n",
            "add :: proc{add_int, add_f32}\n",
        ),
        "
        Struct Vec
          Field x
          Field y
        Enum Shape
          EnumMember Circle
          EnumMember Square
        Struct Value
        Constant MAX
        Variable counter
        Function length
          Function helper
        Function add
        ",
    );
    let gleam = concat!(
        "import gleam/io\n",
        "pub type Shape {\n  Circle(radius: Float)\n  Square\n}\n",
        "pub type Point =\n  #(Int, Int)\n",
        "pub opaque type Id {\n  Id(Int)\n}\n",
        "const max = 10\n",
        "@external(erlang, \"math\", \"pi\")\n",
        "pub fn pi() -> Float\n",
        "pub fn area(shape: Shape) -> Float {\n  case shape {\n    Circle(r) -> pi() *. r *. r\n    Square -> 1.0\n  }\n}\n",
    );
    check_outline(
        "gleam",
        gleam,
        "
        Enum Shape
          EnumMember Circle
            Field radius
          EnumMember Square
        TypeAlias Point
        Enum Id
          EnumMember Id
        Constant max
        Function pi
        Function area
        ",
    );
    let outline = syntax().outline(&lang("gleam"), gleam);
    let area = outline.iter().find(|i| i.name == "area").expect("area");
    assert_eq!(area.detail.as_deref(), Some("(shape: Shape)"));
    check_outline(
        "elixir",
        "defmodule Foo.Bar do\n  def go(a), do: a\n  defp priv(b) do\n    b\n  end\n  defmacro m(x), do: x\nend\n",
        "
        Module Foo.Bar
          Function go
          Function priv
          Macro m
        ",
    );
    check_outline(
        "haskell",
        "module Foo where\ndata Shape = Circle Int | Square\nclass C a where\n  m :: a -> Int\ngo :: Int -> Int\ngo a = a\n",
        "
        Module Foo
        Enum Shape
          EnumMember Circle
          EnumMember Square
        Interface C
          Method m
        Function go
        ",
    );
    check_outline(
        "ocaml",
        "type t = { a : int }\nlet go x = x\nmodule M = struct\n  let inner y = y\nend\n",
        "
        Struct t
          Field a
        Function go
        Module M
          Function inner
        ",
    );
    check_outline(
        "ocaml.interface",
        "type t\nval go : int -> int\nmodule type S = sig val f : int -> int end\n",
        "
        TypeAlias t
        Function go
        Interface S
          Method f
        ",
    );
    check_outline(
        "terraform",
        "variable \"region\" {\n  default = \"us\"\n}\nresource \"aws_instance\" \"web\" {\n  ami = \"x\"\n}\n",
        "
        Struct variable.region
          Property default
        Struct resource.aws_instance.web
          Property ami
        ",
    );
    check_outline(
        "proto",
        "syntax = \"proto3\";\npackage foo.v1;\nmessage Foo {\n  int32 a = 1;\n  enum Kind { K0 = 0; }\n}\nservice Svc {\n  rpc Get(Foo) returns (Foo);\n}\n",
        "
        Package foo.v1
        Struct Foo
          Field a
          Enum Kind
            EnumMember K0
        Interface Svc
          Method Get
        ",
    );
    check_outline(
        "graphql",
        "type Query {\n  user(id: ID!): User\n}\nenum Role { ADMIN }\nquery GetUser { user(id: 1) { id } }\n",
        "
        Class Query
          Field user
        Enum Role
          EnumMember ADMIN
        Function GetUser
        ",
    );
    check_outline(
        "prisma",
        "datasource db {\n  provider = \"sqlite\"\n}\nmodel User {\n  id Int @id\n  @@map(\"users\")\n}\nenum Role {\n  ADMIN\n}\n",
        "
        Module db
        Class User
          Field id
        Enum Role
          EnumMember ADMIN
        ",
    );
    check_outline(
        "nix",
        "{ pkgs, ... }:\nlet\n  foo = 1;\n  bar = x: x;\nin { inherit foo; }\n",
        "
        Property foo
        Function bar
        ",
    );
    check_outline(
        "makefile",
        "CC := gcc\nall: build\nbuild: main.o\n\t$(CC) -o app main.o\n",
        "
        Variable CC
        Function all
        Function build
        ",
    );
    check_outline(
        "gdscript",
        "class_name Player\nextends Node\n\nsignal died\nenum State { IDLE, RUN }\nconst SPEED = 2\n@export var hp := 3\n\nfunc _init(a):\n\tpass\n\nfunc jump(height: float) -> void:\n\tvar local = 1\n\nclass Inner:\n\tvar x = 0\n\tfunc go():\n\t\tpass\n",
        "
        Class Player
        Event died
        Enum State
          EnumMember IDLE
          EnumMember RUN
        Constant SPEED
        Field hp
        Constructor _init
        Function jump
        Class Inner
          Field x
          Method go
        ",
    );
    check_outline(
        "cmake",
        "project(Foo)\nfunction(my_fn arg)\n  message(${arg})\nendfunction()\nadd_executable(app main.c)\n",
        "
        Module Foo
        Function my_fn
        Class app
        ",
    );
}

// ---- folding ----

#[test]
fn folding_rust() {
    let src = r#"use a;
use b::{
    c,
};

// one
// two
// three
fn f() {
    let v = vec![
        1,
    ];
}

/* block
   comment */
// region Helpers
fn g() {}
// endregion
"#;
    assert_eq!(
        folds("rust", src),
        vec![
            (0, 3, FoldKind::Imports),
            (1, 3, FoldKind::Region),
            (5, 7, FoldKind::Comment),
            (8, 12, FoldKind::Region),
            (9, 11, FoldKind::Region),
            (14, 15, FoldKind::Comment),
            (16, 18, FoldKind::Region),
        ]
    );
}

#[test]
fn folding_typescript_import_run_ending_with_multiline_import() {
    let src = "import { ZodError } from 'zod'\nimport { Library } from './library.js'\nimport {\n  CreationIntent,\n} from './creation-assistant.js'\n";
    assert!(folds("typescript", src).contains(&(0, 4, FoldKind::Imports)));
}

#[test]
fn folding_script_imports_in_web_containers() {
    use ide_core::DocId;
    use std::sync::Arc;

    let src = "<template><div/></template>\n<script setup lang=\"ts\">\nimport { ref, normalizeStyle } from 'vue'\nimport { Button, CheckableTagGroup, Divider, Space } from 'antdv-next'\n</script>\n";
    let cache = SyntaxCache::new(Arc::new(Syntax::new()));
    for id in ["vue", "html", "svelte", "jsp"] {
        let expected = (2, 3, FoldKind::Imports);
        assert!(folds(id, src).contains(&expected), "{id}");
        let doc = DocId::next();
        cache.open(doc, &lang(id), 0);
        let cached = cache.folding(doc, &lang(id), 0, src);
        assert!(cached.iter().any(|f| (f.start_line, f.end_line, f.kind) == expected), "{id}");
    }

    let js = "<script>\r\nimport a from 'a'\r\nimport b from 'b'\r\n</script>\r\n";
    assert!(folds("vue", js).contains(&(1, 2, FoldKind::Imports)));
    let json = "<script type=\"application/json\">\nimport a from 'a'\nimport b from 'b'\n</script>\n";
    assert!(!folds("vue", json).iter().any(|f| f.2 == FoldKind::Imports));
}

#[test]
fn folding_xml_custom_regions() {
    for (start, end) in [
        ("<!--region要折叠的内容-->", "<!-- endregion -->"),
        ("<!--region name-->", "<!--endregion-->"),
        ("<!-- <editor-fold desc=\"Head\"> -->", "<!-- </editor-fold> -->"),
    ] {
        let text = format!("<project>\n  {start}\n  <name>demo</name>\n  {end}\n</project>\n");
        assert!(folds("xml", &text).contains(&(1, 3, FoldKind::Region)), "{text}");
    }
}

#[test]
fn folding_python_inline_region_marker_in_single_line_node() {
    let src = "x = 1  # region R\ny = 2\n# endregion\n";
    assert_eq!(folds("python", src), vec![(0, 2, FoldKind::Region)]);
}

#[test]
fn folding_single_line_nodes_without_comments_are_unchanged() {
    let src = "x = a.b.c(d, e, f)\ny = [1, 2, 3]\n";
    let found = folds("python", src);
    assert!(found.is_empty(), "no-comment single-line nodes must not fold: {found:?}");
    let src = "x = 1  # one\n# two\n# three\ny = 2\n";
    assert_eq!(folds("python", src), vec![(1, 2, FoldKind::Comment)]);
}

#[test]
fn folding_custom_regions_use_configured_comment_tokens() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../../../fixtures/folding/regions.json")).unwrap();
    let registry = LanguageRegistry::load(None).unwrap();
    let cache = SyntaxCache::new(std::sync::Arc::new(Syntax::new()));
    for language in fixture["languages"].as_array().unwrap() {
        let id = language.as_str().unwrap();
        let cfg = registry.get(&lang(id)).unwrap();
        let mut tokens = Vec::new();
        if let Some(line) = &cfg.line_comment {
            tokens.push((line.as_str(), ""));
        }
        if let Some((open, close)) = &cfg.block_comment {
            tokens.push((open.as_str(), close.as_str()));
        }
        for (open, close) in tokens {
            for space in ["", " ", "  "] {
                // Word delimiters require a separator in the language itself.
                if space.is_empty() && open.ends_with(|c: char| c.is_ascii_alphanumeric()) {
                    continue;
                }
                let wrap = |body: &str| format!("  {open}{space}{body}{space}{close}");
                for marker in fixture["markers"].as_array().unwrap() {
                    let start = wrap(marker["start"].as_str().unwrap());
                    let end = wrap(marker["end"].as_str().unwrap());
                    let tokens = folding::CommentTokens::from(&cfg);
                    assert_eq!(folding::region_marker(&start, &tokens), Some(true), "{id}: {start}");
                    assert_eq!(folding::region_marker(&end, &tokens), Some(false), "{id}: {end}");
                    // Ruby block delimiters must occupy separate lines; Haskell
                    // interprets `--` followed immediately by a symbol as an operator.
                    if (id == "ruby" && open == "=begin") || (id == "haskell" && space.is_empty()) {
                        continue;
                    }
                    let text = format!("{start}\n\n{end}\n");
                    let expected = vec![(0, 2, FoldKind::Region)];
                    assert_eq!(folds(id, &text), expected, "{id}: {text}");
                    let doc = ide_core::DocId::next();
                    cache.open(doc, &lang(id), 0);
                    let actual = cache.folding(doc, &lang(id), 0, &text);
                    assert_eq!(cache.folding(doc, &lang(id), 0, &text), actual);
                    cache.close(doc);
                    assert_eq!(
                        actual.iter().map(|f| (f.start_line, f.end_line, f.kind)).collect::<Vec<_>>(),
                        expected,
                        "cached {id}: {text}"
                    );
                    let nested = format!("{end}\n\n{start}\n{start}\n\n{end}\n{end}\n{start}\n");
                    assert_eq!(
                        folds(id, &nested),
                        vec![(2, 6, FoldKind::Region), (3, 5, FoldKind::Region)],
                        "nested {id}: {nested}"
                    );
                }
                for invalid in fixture["invalid"].as_array().unwrap() {
                    let start = wrap(invalid.as_str().unwrap());
                    assert_eq!(
                        folding::region_marker(&start, &folding::CommentTokens::from(&cfg)),
                        None,
                        "invalid {id}: {start}"
                    );
                }
            }
        }
    }
}

#[test]
fn folding_python_bodies_start_at_header() {
    let src = "import os\nimport sys\n\nclass A:\n    def f(self):\n        return [\n            1,\n        ]\n\n\ndef g():\n    pass\n";
    assert_eq!(
        folds("python", src),
        vec![
            (0, 1, FoldKind::Imports),
            (3, 7, FoldKind::Region),
            (4, 7, FoldKind::Region),
            (5, 7, FoldKind::Region),
            (10, 11, FoldKind::Region),
        ]
    );
}

#[test]
fn folding_python_docstrings_are_comments() {
    let src = r#""""Module doc.
More.
"""

class A:
    """Class doc.
    More.
    """
    def f(self):
        """Method doc.
        More.
        """
        return 1
"#;
    assert_eq!(
        folds("python", src),
        vec![
            (0, 2, FoldKind::Comment),
            (4, 12, FoldKind::Region),
            (5, 7, FoldKind::Comment),
            (8, 12, FoldKind::Region),
            (9, 11, FoldKind::Comment),
        ]
    );
}

#[test]
fn folding_python_single_line_or_later_strings_are_not_docstrings() {
    // A one-line docstring has nothing to fold; a multi-line string that is not
    // the opening statement stays an ordinary string fold, not a doc comment.
    let src = r#"x = 1
"""Later string.
Still later.
"""

def f():
    """One line."""
    return 1
"#;
    let found = folds("python", src);
    assert!(!found.contains(&(1, 3, FoldKind::Comment)), "later string must not be a doc comment: {found:?}");
    assert!(found.contains(&(1, 3, FoldKind::Region)), "later string still folds as a string: {found:?}");
    assert!(!found.iter().any(|f| f.2 == FoldKind::Comment), "single-line docstring has no fold: {found:?}");
}

#[test]
fn folding_elixir_doc_strings_are_comments() {
    let src = r#"defmodule Foo do
  @moduledoc """
  Module doc.
  More.
  """

  @doc ~S"""
  Function doc.
  More.
  """
  def bar, do: :ok

  @doc "one line"
  def baz, do: :ok
end
"#;
    assert_eq!(
        folds("elixir", src),
        vec![(0, 14, FoldKind::Region), (1, 4, FoldKind::Comment), (6, 9, FoldKind::Comment),]
    );
}

#[test]
fn folding_data_and_markup() {
    assert_eq!(
        folds("json", "{\n  \"a\": [\n    1\n  ],\n  \"b\": {}\n}\n"),
        vec![(0, 5, FoldKind::Region), (1, 3, FoldKind::Region)]
    );
    assert_eq!(
        folds("yaml", "a:\n  b: 1\n  c:\n    - x\n    - y\nd: 2\n"),
        vec![(0, 4, FoldKind::Region), (2, 4, FoldKind::Region)]
    );
    assert_eq!(
        folds("html", "<div>\n  <!-- a\n  b -->\n  <p>x</p>\n</div>\n"),
        vec![(0, 4, FoldKind::Region), (1, 2, FoldKind::Comment)]
    );
    assert_eq!(
        folds("markdown", "# A\n\ntext\n\n```rust\nfn x() {}\n```\n\n# B\n\nmore\n"),
        vec![(0, 6, FoldKind::Region), (4, 6, FoldKind::Region), (8, 10, FoldKind::Region)]
    );
}

#[test]
fn folding_go_imports_and_ruby_ends() {
    assert_eq!(
        folds("go", "package main\n\nimport (\n\t\"fmt\"\n\t\"os\"\n)\n\nfunc main() {\n}\n"),
        vec![(2, 5, FoldKind::Imports), (7, 8, FoldKind::Region)]
    );
    assert_eq!(
        folds("ruby", "class A\n  def f\n    1\n  end\nend\n"),
        vec![(0, 4, FoldKind::Region), (1, 3, FoldKind::Region)]
    );
}

#[test]
fn fish_outline_and_keyword_block_folds() {
    let src = "function a\n  if true\n    echo 1\n  else\n    echo 2\n  end\nend\n\nfunction b; end\n";
    let names: Vec<_> = syntax().outline(&lang("fish"), src).into_iter().map(|s| s.name).collect();
    assert_eq!(names, ["a", "b"]);
    assert_eq!(folds("fish", src), [(0, 6, FoldKind::Region), (1, 5, FoldKind::Region)]);
}

#[test]
fn folding_gleam_keyword_led_braces_imports_and_doc_comments() {
    let src = concat!(
        "import gleam/io\n",
        "import gleam/list\n",
        "\n",
        "/// Says which.\n",
        "/// Twice.\n",
        "pub fn main() {\n",
        "  case 1 {\n",
        "    1 -> io.println(\"one\")\n",
        "    _ -> io.println(\"other\")\n",
        "  }\n",
        "}\n",
        "\n",
        "pub type Shape {\n",
        "  Circle(radius: Float)\n",
        "  Square\n",
        "}\n",
    );
    assert_eq!(
        folds("gleam", src),
        vec![
            (0, 1, FoldKind::Imports),
            (3, 4, FoldKind::Comment),
            (5, 10, FoldKind::Region),
            (6, 9, FoldKind::Region),
            (12, 15, FoldKind::Region),
        ]
    );
}

#[test]
fn go_compact_folds_keep_only_single_line_statements_inline() {
    let src = r#"package main

func f() {
    if err != nil {
        return err
    }
    if err != nil {
        return err // keep the comment on its own line
    }
    switch mode {
    case "compact":
        run()
    case "multi":
        run()
        stop()
    default:
        return err
    }
    if err != nil {
        return fmt.Errorf(
            "keep both lines")
    }
}
"#;
    let found = folds("go", src);
    let compact: Vec<_> = found.iter().copied().filter(|r| r.2 == FoldKind::Compact).collect();
    assert_eq!(compact, [(3, 5, FoldKind::Compact), (10, 11, FoldKind::Compact), (15, 16, FoldKind::Compact)]);
    assert!(found.contains(&(6, 8, FoldKind::Region)));
    assert!(found.contains(&(18, 21, FoldKind::Region)));
}

#[test]
fn go_compact_if_folds_are_limited_to_conventional_error_guards() {
    for (guard, kind) in [
        ("err != nil", FoldKind::Compact),
        ("nil != err", FoldKind::Compact),
        ("parseErr := parse(); parseErr != nil", FoldKind::Compact),
        ("cfg != nil", FoldKind::Region),
        ("err == nil", FoldKind::Region),
        ("invalid", FoldKind::Region),
    ] {
        let source = format!(
            "package main\nfunc f() error {{\n    if {guard} {{\n        return err\n    }}\n    return nil\n}}\n"
        );
        assert!(folds("go", &source).contains(&(2, 4, kind)), "unexpected fold for {guard}");
    }
}

#[test]
fn folding_swift_control_flow_and_haskell_binds() {
    assert_eq!(
        folds("swift", "func f() {\n    if x {\n        g()\n    }\n    for i in xs {\n        g()\n    }\n}\n"),
        vec![(0, 7, FoldKind::Region), (1, 3, FoldKind::Region), (4, 6, FoldKind::Region)]
    );
    assert_eq!(
        folds("haskell", "main :: IO ()\nmain = do\n  putStrLn \"a\"\n  putStrLn \"b\"\n"),
        vec![(1, 3, FoldKind::Region)]
    );
}

#[test]
fn folds_are_unique_per_start_line_and_sorted() {
    for (id, src) in [
        ("typescript", "foo(function () {\n  bar([\n    1,\n  ]);\n});\n"),
        ("java", "class A {\n  void f() {\n    if (x) {\n    } else {\n    }\n  }\n}\n"),
    ] {
        let f = folds(id, src);
        assert!(f.windows(2).all(|w| w[0].0 < w[1].0), "{id}: {f:?}");
        assert!(f.iter().all(|(s, e, _)| s < e));
    }
}

// ---- selection ranges ----

fn sel_texts(id: &str, src: &str, caret: &str) -> Vec<String> {
    let at = src.find(caret).expect("caret marker");
    let src = src.replacen(caret, "", 1);
    let offset = src[..at].encode_utf16().count() as u32;
    let lines: Vec<&str> = src.split('\n').collect();
    let to_byte = |p: Pos| {
        let line_start: usize = lines[..p.line as usize].iter().map(|l| l.len() + 1).sum();
        let line = lines[p.line as usize];
        line_start + crate::syntax::lines::utf16_to_byte(line, p.col as usize)
    };
    syntax()
        .selection_ranges(&lang(id), &src, offset)
        .into_iter()
        .map(|r| src[to_byte(r.start)..to_byte(r.end)].to_owned())
        .collect()
}

#[test]
fn selection_ranges_rust_grow_outwards() {
    let src = "fn main() {\n    let total = compute(a + b|, c);\n}\n";
    let ranges = sel_texts("rust", src, "|");
    assert_eq!(ranges[0], "b");
    assert_eq!(ranges[1], "a + b");
    assert_eq!(ranges[2], "a + b, c");
    assert_eq!(ranges[3], "(a + b, c)");
    assert_eq!(ranges[4], "compute(a + b, c)");
    assert!(ranges.contains(&"let total = compute(a + b, c);".to_owned()));
    assert!(ranges.contains(&"{\n    let total = compute(a + b, c);\n}".to_owned()));
    assert_eq!(ranges.last().unwrap(), &src.replacen('|', "", 1));
    // Strictly growing.
    assert!(ranges.windows(2).all(|w| w[0].len() < w[1].len()));
}

#[test]
fn selection_ranges_words_inside_comments_and_strings() {
    let ranges = sel_texts("python", "x = \"hello wo|rld\"\n", "|");
    assert_eq!(&ranges[..3], &["world".to_owned(), "hello world".to_owned(), "\"hello world\"".to_owned()]);
    let ranges = sel_texts("rust", "// some com|ment text\nfn a() {}\n", "|");
    assert_eq!(ranges[0], "comment");
    assert_eq!(ranges[1], "// some comment text");
}

#[test]
fn selection_ranges_utf16_and_fallback() {
    let ranges = sel_texts("rust", "fn f() { let s = \"😀\"; let ab|c = 1; }\n", "|");
    assert_eq!(ranges[0], "abc");
    let ranges = sel_texts("plaintext", "one two\n  three fo|ur  \nfive\n", "|");
    assert_eq!(ranges, vec!["four", "three four", "  three four  ", "one two\n  three four  \nfive\n"]);
}

#[test]
fn caret_after_identifier_selects_it() {
    let ranges = sel_texts("typescript", "foo(bar|);\n", "|");
    assert_eq!(ranges[0], "bar");
}

#[test]
fn large_input_is_not_parsed() {
    let big = "a".repeat(MAX_PARSE_BYTES + 1);
    assert!(syntax().outline(&lang("rust"), &big).is_empty());
}

// --- web references -------------------------------------------------------------

fn web_defs(id: &str, src: &str) -> Vec<(String, SymbolKind, u32, u32)> {
    syntax()
        .web_definitions(&lang(id), src)
        .into_iter()
        .map(|t| (t.name, t.kind, t.range.start.line, t.range.start.col))
        .collect()
}

fn web_ref(id: &str, src: &str) -> Option<(WebReferenceKind, String, u32, u32)> {
    let at = src.find('|').expect("caret marker");
    let text = src.replace('|', "");
    let line = text[..at].matches('\n').count() as u32;
    let col = (at - text[..at].rfind('\n').map_or(0, |i| i + 1)) as u32;
    syntax()
        .web_reference_at(&lang(id), &text, Pos::new(line, col))
        .map(|r| (r.kind, r.name, r.range.start.col, r.range.end.col))
}

#[test]
fn web_definitions_of_stylesheets_and_style_elements() {
    let css = ".a.b, div#main > .c:hover { color: var(--x); --y: 1px; }\n@media (x) { .d {} }\n";
    assert_eq!(
        web_defs("css", css),
        vec![
            (".a".into(), CSS_CLASS, 0, 1),
            (".b".into(), CSS_CLASS, 0, 3),
            ("#main".into(), CSS_ID, 0, 10),
            (".c".into(), CSS_CLASS, 0, 18),
            ("--y".into(), CSS_VARIABLE, 0, 45),
            (".d".into(), CSS_CLASS, 1, 14),
        ]
    );
    // Pseudo-classes (`:hover`) are not classes; nested SCSS rules parse with the CSS grammar.
    assert!(!web_defs("css", css).iter().any(|d| d.0 == ".hover"));
    assert!(web_defs("scss", ".card { &:hover { } .title { } }").iter().any(|d| d.0 == ".title"));
    let html = "<p class=\"x\">\n<style>\n  .card { --gap: 2px }\n</style>";
    assert_eq!(web_defs("html", html), vec![(".card".into(), CSS_CLASS, 2, 3), ("--gap".into(), CSS_VARIABLE, 2, 10)]);
    assert!(syntax().tags(&lang("css"), css).iter().any(|t| t.name == ".a"));
    assert!(syntax().has_symbols(&lang("css")) && syntax().has_symbols(&lang("vue")));
}

#[test]
fn web_references_in_attributes_and_stylesheets() {
    use WebReferenceKind::*;
    assert_eq!(web_ref("html", r##"<div class="card bi|g">"##), Some((Class, "big".into(), 17, 20)));
    assert_eq!(web_ref("html", r##"<div class="|card big">"##), Some((Class, "card".into(), 12, 16)));
    assert_eq!(web_ref("html", r##"<div id="ma|in">"##), Some((Id, "main".into(), 9, 13)));
    assert_eq!(web_ref("html", r##"<a href="#to|p">"##), Some((Anchor, "top".into(), 9, 13)));
    assert_eq!(web_ref("html", r##"<a href="page.ht|ml">"##), None);
    assert_eq!(
        web_ref("html", r##"<p style="color: var(--ac|cent)">"##),
        Some((CssVariable, "--accent".into(), 21, 29))
    );
    assert_eq!(web_ref("html", "<style>\n.a { color: var(--x|) }\n</style>").map(|r| r.1), Some("--x".into()));
    assert_eq!(web_ref("css", ".a { color: var(--a|ccent, red) }"), Some((CssVariable, "--accent".into(), 16, 24)));
    assert_eq!(web_ref("css", ".a { color: re|d }"), None);
    assert_eq!(web_ref("vue", r##"<template><div class="ti|tle"/></template>"##).map(|r| r.0), Some(Class));
}

#[test]
fn web_anchors_find_ids_and_names() {
    let html = "<h2 id=\"top\">x</h2>\n<a name=\"top\"></a>\n<p class=\"top\">";
    let found: Vec<(u32, u32)> =
        syntax().web_anchors(&lang("html"), html, "top").into_iter().map(|r| (r.start.line, r.start.col)).collect();
    assert_eq!(found, vec![(0, 8), (1, 9)]);
}

#[test]
fn web_file_references_in_attributes_and_stylesheets() {
    let refs = |id: &str, src: &str| -> Vec<String> {
        syntax().web_file_references(&lang(id), src).into_iter().map(|r| r.value).collect()
    };
    let html = concat!(
        "<link href=\"css/a.css\"><img srcset=\"a.png 1x, b.png 2x\" src=img/c.png alt=\"x\">\n",
        "<a href=\"#top\" class=\"k\">t</a><div style=\"background: url(d.svg)\"></div>\n",
        "<style>@import \"e.css\"; .x { background: url('f.png') }</style>",
    );
    assert_eq!(refs("html", html), ["css/a.css", "a.png", "b.png", "img/c.png", "#top", "d.svg", "e.css", "f.png"]);
    assert_eq!(refs("css", "@import url(g.css);\n.y { mask: url(\"h.svg#i\") }"), ["g.css", "h.svg#i"]);
    let first = &syntax().web_file_references(&lang("html"), html)[0];
    assert_eq!((first.range.start.col, first.range.end.col), (12, 21));
}

#[test]
fn literals_are_outermost_comments_and_strings() {
    let src = "// note \"q\"\nfn main() { let s = \"a // b\"; /* c */ let c = 'x'; }\n";
    let found: Vec<(&str, LiteralKind)> =
        syntax().literals(&lang("rust"), src).unwrap().iter().map(|l| (&src[l.start..l.end], l.kind)).collect();
    assert_eq!(
        found,
        vec![
            ("// note \"q\"", LiteralKind::Comment),
            ("\"a // b\"", LiteralKind::String),
            ("/* c */", LiteralKind::Comment),
            ("'x'", LiteralKind::String),
        ]
    );
    assert!(syntax().literals(&lang("plaintext"), "// x").is_none());
}

/// `name: visibility` for every outline item, depth-first.
fn visibilities(id: &str, src: &str) -> Vec<(String, Option<Visibility>)> {
    fn go(items: &[OutlineItem], out: &mut Vec<(String, Option<Visibility>)>) {
        for i in items {
            out.push((i.name.clone(), i.visibility));
            go(&i.children, out);
        }
    }
    let mut out = Vec::new();
    go(&syntax().outline(&lang(id), src), &mut out);
    out
}

fn vis_of(list: &[(String, Option<Visibility>)], name: &str) -> Option<Visibility> {
    list.iter().find(|(n, _)| n == name).unwrap_or_else(|| panic!("no {name} in {list:?}")).1
}

#[test]
fn outline_visibility_rust() {
    let src = "pub struct S { a: i32, pub b: i32, pub(crate) c: i32 }\n\
               trait T { fn req(&self); }\n\
               impl T for S { fn req(&self) {} }\n\
               impl S { pub fn new() {} fn helper() {} }\n\
               fn main() {}\n";
    let v = visibilities("rust", src);
    assert_eq!(vis_of(&v, "S"), Some(Visibility::Public));
    assert_eq!(vis_of(&v, "a"), Some(Visibility::Private));
    assert_eq!(vis_of(&v, "b"), Some(Visibility::Public));
    assert_eq!(vis_of(&v, "c"), Some(Visibility::Package));
    assert_eq!(vis_of(&v, "new"), Some(Visibility::Public));
    assert_eq!(vis_of(&v, "helper"), Some(Visibility::Private));
    assert_eq!(vis_of(&v, "main"), Some(Visibility::Private));
    assert_eq!(vis_of(&v, "impl T for S"), None);
    // Trait members and trait impl members follow the trait.
    assert!(v.iter().filter(|(n, _)| n == "req").all(|(_, vis)| vis.is_none()));
}

#[test]
fn outline_visibility_gleam() {
    let src = "pub type Shape {\n  Circle(radius: Float)\n  Square\n}\n\
               type Hidden {\n  Hidden(label: Int)\n}\n\
               pub opaque type Id {\n  Id(Int)\n}\n\
               type Pair =\n  #(Int, Int)\n\
               const max = 10\n\
               pub const min = 0\n\
               pub fn area(s: Shape) -> Float {\n  1.0\n}\n\
               fn helper() {\n  Nil\n}\n";
    let v = visibilities("gleam", src);
    assert_eq!(vis_of(&v, "Shape"), Some(Visibility::Public));
    assert_eq!(vis_of(&v, "Hidden"), Some(Visibility::Private));
    assert_eq!(vis_of(&v, "Id"), Some(Visibility::Public));
    assert_eq!(vis_of(&v, "Pair"), Some(Visibility::Private));
    assert_eq!(vis_of(&v, "max"), Some(Visibility::Private));
    assert_eq!(vis_of(&v, "min"), Some(Visibility::Public));
    assert_eq!(vis_of(&v, "area"), Some(Visibility::Public));
    assert_eq!(vis_of(&v, "helper"), Some(Visibility::Private));
    // Constructors and labelled fields carry no visibility of their own.
    for name in ["Circle", "Square", "radius", "label"] {
        assert_eq!(vis_of(&v, name), None, "{name}");
    }
}

#[test]
fn outline_visibility_java_ts_python() {
    let java = "public class A {\n  private int x;\n  protected void p() {}\n  void pkg() {}\n  public A() {}\n}\ninterface I { void m(); }\n";
    let v = visibilities("java", java);
    assert_eq!(vis_of(&v, "x"), Some(Visibility::Private));
    assert_eq!(vis_of(&v, "p"), Some(Visibility::Protected));
    assert_eq!(vis_of(&v, "pkg"), Some(Visibility::Package));
    assert_eq!(vis_of(&v, "A"), Some(Visibility::Public));
    assert_eq!(vis_of(&v, "m"), None);

    let ts = "class C {\n  private a = 1;\n  protected b(): void {}\n  c(): void {}\n  #d = 2;\n}\n";
    let v = visibilities("typescript", ts);
    assert_eq!(vis_of(&v, "a"), Some(Visibility::Private));
    assert_eq!(vis_of(&v, "b"), Some(Visibility::Protected));
    assert_eq!(vis_of(&v, "c"), None);
    assert_eq!(vis_of(&v, "#d"), Some(Visibility::Private));

    let py = "class K:\n    def _hidden(self): pass\n    def __init__(self): pass\n    def shown(self): pass\n";
    let v = visibilities("python", py);
    assert_eq!(vis_of(&v, "_hidden"), Some(Visibility::Private));
    assert_eq!(vis_of(&v, "__init__"), None);
    assert_eq!(vis_of(&v, "shown"), None);
}

#[test]
fn outline_visibility_php_explicit_modifiers() {
    // #8488: PHP `public` must not be treated as Rust `pub(...)` package visibility.
    let src = r#"<?php
class Demo
{
    const C = 1;

    private $hiddenProp;
    public $publicProp;

    function implicit() {}
    public function explicitPublic() {}
    private function explicitPrivate() {}
    protected function explicitProtected() {}
}
"#;
    let v = visibilities("php", src);
    assert_eq!(vis_of(&v, "C"), None);
    assert_eq!(vis_of(&v, "$hiddenProp"), Some(Visibility::Private));
    assert_eq!(vis_of(&v, "$publicProp"), Some(Visibility::Public));
    assert_eq!(vis_of(&v, "implicit"), None);
    assert_eq!(vis_of(&v, "explicitPublic"), Some(Visibility::Public));
    assert_eq!(vis_of(&v, "explicitPrivate"), Some(Visibility::Private));
    assert_eq!(vis_of(&v, "explicitProtected"), Some(Visibility::Protected));
}

#[test]
fn merge_visibility_matches_by_name_and_position() {
    fn clear(items: &mut [OutlineItem]) {
        for i in items {
            i.visibility = None;
            clear(&mut i.children);
        }
    }
    let src = "struct S { a: i32 }\nfn f() {}\n";
    let ts = syntax().outline(&lang("rust"), src);
    let mut lsp = ts.clone();
    clear(&mut lsp);
    lsp[1].name = "renamed".into();
    crate::merge_visibility(&mut lsp, &ts);
    assert_eq!(lsp[0].visibility, Some(Visibility::Private));
    assert_eq!(lsp[0].children[0].visibility, Some(Visibility::Private));
    assert_eq!(lsp[1].visibility, None);
}

#[test]
fn merge_kinds_names_types_a_server_reported_as_values_or_type_parameters() {
    fn kinds(items: &[OutlineItem], out: &mut Vec<(String, SymbolKind)>) {
        for i in items {
            out.push((i.name.clone(), i.kind));
            kinds(&i.children, out);
        }
    }
    /// The syntax outline with each kind replaced as a server reports it.
    fn as_server(ts: &[OutlineItem], server: &[(&str, SymbolKind)]) -> Vec<OutlineItem> {
        fn set(items: &mut [OutlineItem], server: &[(&str, SymbolKind)], at: &mut usize) {
            for i in items {
                i.kind = server[*at].1;
                assert_eq!(i.name, server[*at].0);
                *at += 1;
                set(&mut i.children, server, at);
            }
        }
        let mut lsp = ts.to_vec();
        set(&mut lsp, server, &mut 0);
        lsp
    }
    fn merged(language: &str, src: &str, server: &[(&str, SymbolKind)]) -> Vec<(String, SymbolKind)> {
        let ts = syntax().outline(&lang(language), src);
        let mut lsp = as_server(&ts, server);
        crate::merge_kinds(&mut lsp, &ts);
        let mut out = Vec::new();
        kinds(&lsp, &mut out);
        out
    }
    use SymbolKind as K;
    let owned = |v: &[(&str, SymbolKind)]| v.iter().map(|(n, k)| (n.to_string(), *k)).collect::<Vec<_>>();

    // typescript-language-server: a type alias is a Variable; `const` is one too.
    let ts = "type Cents = number;\ninterface Shape {}\nconst rate = 1;\n";
    assert_eq!(
        merged("typescript", ts, &[("Cents", K::Variable), ("Shape", K::Interface), ("rate", K::Variable)]),
        owned(&[("Cents", K::TypeAlias), ("Shape", K::Interface), ("rate", K::Variable)]),
    );

    // rust-analyzer: type aliases and associated types are TypeParameters, a trait an Interface.
    let rs = "pub type Meters = u32;\ntrait Measure { type Unit; }\nstruct Rope;\nimpl Measure for Rope { type Unit = Meters; }\n";
    assert_eq!(
        merged(
            "rust",
            rs,
            &[
                ("Meters", K::TypeParameter),
                ("Measure", K::Interface),
                ("Unit", K::TypeParameter),
                ("Rope", K::Struct),
                ("impl Measure for Rope", K::Variable),
                ("Unit", K::TypeParameter),
            ],
        ),
        owned(&[
            ("Meters", K::TypeAlias),
            ("Measure", K::Interface),
            ("Unit", K::TypeAlias),
            ("Rope", K::Struct),
            ("impl Measure for Rope", K::Variable),
            ("Unit", K::TypeAlias),
        ]),
    );

    // sourcekit-lsp: typealias and associatedtype are TypeParameters.
    let swift = "typealias Meters = Int\nprotocol Measure { associatedtype Unit }\n";
    assert_eq!(
        merged("swift", swift, &[("Meters", K::TypeParameter), ("Measure", K::Interface), ("Unit", K::TypeParameter)]),
        owned(&[("Meters", K::TypeAlias), ("Measure", K::Interface), ("Unit", K::TypeAlias)]),
    );

    // A type kind the server chose stays: clangd's Class for a typedef, gopls's Struct.
    let c = "typedef unsigned int meters;\n";
    assert_eq!(merged("c", c, &[("meters", K::Class)]), owned(&[("meters", K::Class)]));
    let go = "package p\n\ntype Point struct{}\n";
    assert_eq!(
        merged("go", go, &[("p", K::Package), ("Point", K::Struct)]),
        owned(&[("p", K::Package), ("Point", K::Struct)])
    );
}

#[test]
fn spelling_regions_cover_declared_names_only() {
    let src = "// note\nfn parse_input(raw_text: &str) -> Value { let mut counter = helper(raw_text); \"hi\" }\n";
    let found: Vec<(&str, SpellingKind)> =
        syntax().spelling_regions(&lang("rust"), src).unwrap().iter().map(|r| (&src[r.start..r.end], r.kind)).collect();
    assert_eq!(
        found,
        vec![
            ("// note", SpellingKind::Comment),
            ("parse_input", SpellingKind::Name),
            ("raw_text", SpellingKind::Name),
            ("counter", SpellingKind::Name),
            ("\"hi\"", SpellingKind::String),
        ]
    );
    let py = "def load_config(path, retries=3):\n    \"\"\"Doc.\"\"\"\n    total = 0\n";
    let names: Vec<&str> = syntax()
        .spelling_regions(&lang("python"), py)
        .unwrap()
        .iter()
        .filter(|r| r.kind == SpellingKind::Name)
        .map(|r| &py[r.start..r.end])
        .collect();
    assert_eq!(names, ["load_config", "path", "retries", "total"]);
    // Names in paths and calls are uses.
    let rs = "use crate::ui::keymap;\nfn run() { let n = std::ffi::OsStr::new(\"x\"); a::b::millis(); }\n";
    let names: Vec<&str> = syntax()
        .spelling_regions(&lang("rust"), rs)
        .unwrap()
        .iter()
        .filter(|r| r.kind == SpellingKind::Name)
        .map(|r| &rs[r.start..r.end])
        .collect();
    assert_eq!(names, ["run", "n"]);
    let java = "class Bird { String fly(String text) { return text.substring(1); } }\n";
    let names: Vec<&str> = syntax()
        .spelling_regions(&lang("java"), java)
        .unwrap()
        .iter()
        .filter(|r| r.kind == SpellingKind::Name)
        .map(|r| &java[r.start..r.end])
        .collect();
    assert_eq!(names, ["Bird", "fly", "text"]);
}

#[test]
fn spelling_keeps_prose_around_code_in_literals() {
    for (id, src) in [
        (
            "typescript",
            r#"import a from 'pkgname'; export * from 'pkgname'; const key = require("pkgname"); const b = import('pkgname'); const t = `mesage ${xyzzy.foo()} wrng`;"#,
        ),
        ("tsx", r#"const b = {"pkgname": "mesage wrng"};"#),
        ("python", r#"t = f"mesage {xyzzy.foo():>10} wrng""#),
        ("go", "package p\nimport \"pkgname\"\ntype T struct { Key string `json:\"xyzzy\"` }\nvar t = \"mesage wrng\""),
        ("csharp", r#"class Test { string t = $"mesage {xyzzy.foo()} wrng"; }"#),
        ("kotlin", r#"val t = "mesage ${xyzzy.foo()} wrng""#),
        ("java", r#"@SuppressWarnings("pkgname") class Test { String s = "mesage wrng"; }"#),
        ("rust", r#"fn run() { println!("mesage {xyzzy:?} wrng"); }"#),
        ("cpp", "#include \"pkgname.h\"\nconst char* s = \"mesage wrng\";"),
        ("json", r#"{"pkgname": "mesage wrng"}"#),
    ] {
        let parts = syntax().spelling_regions(&lang(id), src).unwrap();
        let strings: String =
            parts.iter().filter(|r| r.kind == SpellingKind::String).map(|r| &src[r.start..r.end]).collect();
        assert!(strings.contains("mesage") && strings.contains("wrng"), "{id}: {strings}");
        assert!(!strings.contains("pkgname") && !strings.contains("xyzzy"), "{id}: {strings}");
    }
}

#[test]
fn spelling_excludes_string_prefix_and_quotes_from_python_prefixed_literals() {
    for (src, forbidden, expected_start, expected_parts) in [
        ("t = f'mesage {xyzzy.foo():>10} wrng'", "f'", Some("mesage"), &["mesage", "wrng"][..]),
        ("s = r'pkgname wrng'", "r'", Some("pkgname"), &["pkgname", "wrng"][..]),
        ("s = b'pkgname wrng'", "b'", Some("pkgname"), &["pkgname", "wrng"][..]),
        ("s = fr'pkgname wrng'", "fr'", Some("pkgname"), &["pkgname", "wrng"][..]),
        ("t = f'''mesage {xyzzy} wrng'''", "f'", Some("mesage"), &["mesage", "wrng"][..]),
        ("s = 'mesage wrng'", "'", Some("mesage"), &["mesage", "wrng"][..]),
        (r#"t = f"mesage {xyzzy.foo()} wrng""#, "f\"", Some("mesage"), &["mesage", "wrng"][..]),
    ] {
        let parts = syntax().spelling_regions(&lang("python"), src).unwrap();
        let regions: Vec<&str> =
            parts.iter().filter(|r| r.kind == SpellingKind::String).map(|r| &src[r.start..r.end]).collect();
        let strings: String = regions.iter().copied().collect();
        for part in expected_parts {
            assert!(strings.contains(part), "{src}: missing {part:?} in {regions:?}");
        }
        assert!(!strings.contains(forbidden), "{src}: unexpectedly kept {forbidden:?} in {regions:?}");
        assert!(!strings.contains("xyzzy"), "{src}: unexpectedly kept interpolation in {regions:?}");
        if let Some(start) = expected_start {
            assert!(
                regions.first().is_some_and(|r| r.starts_with(start)),
                "{src}: expected first string region to start with {start:?}, got {regions:?}"
            );
        }
    }
}

#[test]
fn spelling_skips_exact_code_references_only_in_comments() {
    let src = "// frobnitz, getWidget and missingSymbol; frobnitzes.\nfn getWidget() { frobnitz(); }\n// mesage mesage";
    let parts = syntax().spelling_regions(&lang("rust"), src).unwrap();
    let comments: String =
        parts.iter().filter(|r| r.kind == SpellingKind::Comment).map(|r| &src[r.start..r.end]).collect();
    assert_eq!(comments, "// ,  and missingSymbol; frobnitzes.// mesage mesage");
    assert!(parts.iter().any(|r| r.kind == SpellingKind::Name && &src[r.start..r.end] == "getWidget"));
}

#[test]
fn spelling_keeps_descriptions_outside_documentation_markup() {
    for (id, src) in [
        ("java", "/** {@link xyzzy} <code>xyzzy()</code> @param xyzzy mesage */ class A {}"),
        ("javascript", "/** @param {xyzzy} xyzzy mesage [text](xyzzy) */"),
        ("python", "def run():\n    \"\"\"See :py:func:`xyzzy` mesage\"\"\"\n"),
        ("rust", "// `xyzzy` and https://xyzzy.org and a@xyzzy.org mesage"),
        ("rust", "/// ```rust\n/// xyzzy();\n/// ```\n/// mesage\nfn run() {}"),
    ] {
        let parts = syntax().spelling_regions(&lang(id), src).unwrap();
        let prose: String = parts.iter().map(|r| &src[r.start..r.end]).collect();
        assert!(prose.contains("mesage") && !prose.contains("xyzzy"), "{id}: {prose}");
    }
}

#[test]
fn spelling_regions_mark_raw_strings() {
    // Regions cover the string contents only: prefixes and quotes are carved out
    // (see spelling_excludes_string_prefix_and_quotes_from_python_prefixed_literals).
    let py = r#"a = r"\user" + R'\mesage' + fr"\wrd" + rb"\foo" + "\user""#;
    let found: Vec<(&str, bool)> = syntax()
        .spelling_regions(&lang("python"), py)
        .unwrap()
        .iter()
        .filter(|r| r.kind == SpellingKind::String)
        .map(|r| (&py[r.start..r.end], r.raw))
        .collect();
    assert_eq!(found, vec![(r"\user", true), (r"\mesage", true), (r"\wrd", true), (r"\foo", true), (r"\user", false),]);
    // C# verbatim / Rust raw literals are named by the grammar itself.
    let cs = r#"var s = @"C:\mesage";"#;
    let raw = syntax().spelling_regions(&lang("csharp"), cs).unwrap().iter().any(|r| r.raw);
    assert!(raw, "C# verbatim string should be raw");
    let rs = r#"let s = r"\mesage";"#;
    let raw = syntax().spelling_regions(&lang("rust"), rs).unwrap().iter().any(|r| r.raw);
    assert!(raw, "Rust raw string should be raw");
}

// ---------------------------------------------------------------------------
// Script regions of Vue SFCs and HTML documents

#[test]
fn script_regions_skip_typed_blocks() {
    let src = "<html><body><script type=\"module\">var x = 1;</script>\
               <script type=\"application/json\">{\"a\":1}</script>\
               <script type=\"importmap\">{}</script>\
               <script>var y = 2;</script></body></html>";
    let regions = syntax().script_regions(&lang("html"), src);
    assert_eq!(regions.len(), 2, "module and plain scripts; json/importmap skipped");
    assert_eq!(regions[0].language.as_str(), "javascript");
}

#[test]
fn script_regions_pick_the_lang_attribute() {
    let src = "<script setup lang=\"tsx\">\nconst App = () => <div/>\n</script>\n";
    let regions = syntax().script_regions(&lang("vue"), src);
    assert_eq!(regions.len(), 1);
    assert_eq!(regions[0].language.as_str(), "tsx");
    assert!(regions[0].text.contains("const App"));
}

#[test]
fn script_regions_empty_for_other_languages() {
    assert!(syntax().script_regions(&lang("rust"), "fn main() {}").is_empty());
    assert!(syntax().script_regions(&lang("vue"), "<template><div/></template>").is_empty());
}

#[test]
fn script_regions_classify_attributes() {
    for language in ["vue", "html"] {
        for (attributes, expected) in [
            ("", Some("javascript")),
            ("setup lang=ts", Some("typescript")),
            ("lang='typescript'", Some("typescript")),
            ("lang=tsx", Some("tsx")),
            ("lang=js", Some("javascript")),
            ("lang=jsx", Some("javascript")),
            ("LANG=TS", Some("typescript")),
            ("type=module", Some("javascript")),
            ("TYPE=' text/JAVASCRIPT '", Some("javascript")),
            ("type=application/javascript", Some("javascript")),
            ("type=application/json", None),
            ("type='application/ld+json'", None),
            ("type=text/template", None),
            ("type=importmap", None),
            ("type=speculationrules", None),
            ("lang=coffee", None),
            ("lang=ts type=application/json", None),
            ("src='./external.ts' lang=ts", None),
            ("SRC=external.js", None),
            ("src", None),
        ] {
            let src = format!("<script {attributes}>const value = 1;</script>");
            let regions = syntax().script_regions(&lang(language), &src);
            assert_eq!(regions.len(), usize::from(expected.is_some()), "{language}: {attributes}");
            if let Some(expected) = expected {
                assert_eq!(regions[0].language.as_str(), expected, "{attributes}");
                assert_eq!(regions[0].text, "const value = 1;");
                assert_eq!(&src[regions[0].base..regions[0].base + regions[0].text.len()], regions[0].text);
            }
        }
    }
}

#[test]
fn script_regions_preserve_document_offsets_and_line_endings() {
    use super::lines::LineIndex;

    let src = "<template>中文😀</template>\r\n<script lang=ts>const 名 = '😀';\r\n</script>\r\n<script setup lang=jsx>const View = () => <div/>;</script>";
    let regions = syntax().script_regions(&lang("vue"), src);
    assert_eq!(regions.len(), 2);
    let idx = LineIndex::new(src);
    let doc = ide_text::Document::new(src);
    for (region, (body, pos)) in
        regions.iter().zip([("const 名 = '😀';\r\n", Pos::new(1, 16)), ("const View = () => <div/>;", Pos::new(3, 23))])
    {
        assert_eq!(region.base, src.find(body).unwrap());
        assert_eq!(region.text, body);
        assert_eq!(idx.pos(region.base), pos);
        assert_eq!(idx.pos(region.base), doc.byte_to_pos(src[..region.base].replace("\r\n", "\n").len()));
        assert_eq!(
            idx.pos(region.base + body.len()),
            doc.byte_to_pos(src[..region.base + body.len()].replace("\r\n", "\n").len())
        );
        if let Some(name) = body.find('名') {
            assert_eq!(
                idx.range(region.base + name, region.base + name + '名'.len_utf8()),
                Range::new(Pos::new(1, 22), Pos::new(1, 23))
            );
        }
    }
    let same_line = "<template>中文😀</template><script>let x = 1;</script>";
    let region = &syntax().script_regions(&lang("html"), same_line)[0];
    assert_eq!(LineIndex::new(same_line).pos(region.base), Pos::new(0, 33));
}

#[test]
fn script_regions_tolerate_incomplete_markup() {
    for src in [
        "<script",
        "<script lang=",
        "<script lang='ts",
        "<script>const unfinished =",
        "<template><div><script lang=ts>const x = 1;</script>",
        "<script></script>",
        "<script src='missing.js'>ignored</script><script>const x = 1;",
    ] {
        for region in syntax().script_regions(&lang("vue"), src) {
            assert_eq!(src.get(region.base..region.base + region.text.len()), Some(region.text.as_str()));
        }
    }
}

#[test]
fn script_regions_large_vue_document() {
    for count in [2_000, 4_000, 8_000] {
        let src =
            "<template><div>中文😀</div></template>\r\n<script setup lang=ts>const x = 1;</script>\r\n".repeat(count);
        let start = std::time::Instant::now();
        let regions = syntax().script_regions(&lang("vue"), &src);
        eprintln!("script regions: {} bytes, {count} blocks: {:?}", src.len(), start.elapsed());
        assert_eq!(regions.len(), count);
        assert!(regions.windows(2).all(|pair| pair[0].base < pair[1].base));
    }
}

#[test]
fn script_regions_tolerate_deep_markup() {
    let src = "<div>".repeat(1_000) + "<script>const x = 1;</script>";
    let regions = syntax().script_regions(&lang("html"), &src);
    assert_eq!(regions.len(), 1);
    assert_eq!(regions[0].base, src.find("const").unwrap());
}

// ---------------------------------------------------------------------------
// Outline with nested <script> declarations (Vue SFC / HTML)

#[test]
fn html_outline_nests_script_declarations() {
    let src = "<html><body>\n<script>\nfunction boot() {}\nconst app = 1;\n</script>\n\
               <script type=\"application/json\">{\"a\": 1}</script>\n</body></html>";
    check_outline(
        "html",
        src,
        "
        Field html
          Field body
            Field script
              Function boot
              Constant app
            Field script
        ",
    );
}

#[test]
fn vue_outline_nests_script_declarations_without_a_grammar() {
    let src = "<template>\n  <div class=\"app\"/>\n</template>\n\
               <script setup lang=\"ts\">\ninterface Props { size: number }\nfunction scale(n: number) {}\n</script>\n\
               <style scoped>\n.app { color: red }\n</style>";
    check_outline(
        "vue",
        src,
        "
        Field template
        Field script
          Interface Props
            Property size
          Function scale
        Field style
        ",
    );
}

#[test]
fn script_outline_positions_are_document_coordinates() {
    use super::lines::LineIndex;
    let src = "<template><!-- 😀 --></template>\r\n<script lang=\"ts\">\r\nconst answer = 42;\r\n</script>";
    let outline = syntax().outline(&lang("vue"), src);
    let decl = &outline.iter().find(|i| i.name == "script").unwrap().children[0];
    // Cross-check against the document's own byte -> UTF-16 conversion.
    let idx = LineIndex::new(src);
    let at = src.find("answer").unwrap();
    assert_eq!(decl.selection_range, idx.range(at, at + "answer".len()));
    // `@def.constant` captures the declarator (`answer = 42`), not the `const` keyword.
    assert_eq!(decl.range, idx.range(at, src.find("42;").unwrap() + 2));
}

#[test]
fn cached_outline_matches_syntax_outline_for_web_documents() {
    use ide_core::DocId;
    use std::sync::Arc;
    let cache = SyntaxCache::new(Arc::new(Syntax::new()));
    let id = DocId::next();
    let src = "<template><div/></template>\n<script lang=\"ts\">\nconst app = 1;\n</script>\n";
    cache.open(id, &lang("vue"), 0);
    assert_eq!(cache.outline(id, &lang("vue"), 0, src).as_ref(), &syntax().outline(&lang("vue"), src));
    cache.open(id, &lang("html"), 0);
    assert_eq!(cache.outline(id, &lang("html"), 0, src).as_ref(), &syntax().outline(&lang("html"), src));
}

#[test]
fn script_outlines_compose_positions_across_multiple_blocks() {
    use super::lines::LineIndex;

    let src = "<template>中文😀</template><script lang=ts>/* 中文😀 */ function first() { return 1; }</script>\r\n<script setup lang=ts>/* 中文😀 */ const second = 2;\r\nfunction third() {}\r\n</script>";
    let lines = LineIndex::new(src);
    for id in ["html", "vue", "svelte", "jsp"] {
        let items = syntax().outline(&lang(id), src);
        let scripts: Vec<_> = items.iter().filter(|item| item.name == "script").collect();
        assert_eq!(scripts.len(), 2, "{id}");
        assert_eq!(scripts[0].children.len(), 1);
        assert_eq!(scripts[1].children.len(), 2);
        for (item, name) in scripts.iter().flat_map(|s| &s.children).zip(["first", "second", "third"]) {
            let byte = src.find(name).unwrap();
            assert_eq!(item.name, name);
            assert_eq!(item.selection_range, lines.range(byte, byte + name.len()), "{id}: {name}");
        }
    }
}

#[test]
fn script_outline_attaches_to_case_insensitive_html_tags() {
    check_outline("html", "<SCRIPT>function boot() {}</SCRIPT>", "Field SCRIPT\n  Function boot");
}

#[test]
fn outline_restructuredtext_levels_follow_first_use_of_each_adornment() {
    let src = "\
=========
 Project
=========

Install
~~~~~~~

From source
-----------

Literal block::

    Not a title
    -----------

Intro
--

A paragraph
with a line
------------

.. comment
-----------

Usage
~~~~~

.. note::

   Indented
   --------

Short underline, still a title
------

Underline only
==============
";
    check_outline(
        "restructuredtext",
        src,
        "
        Key Project
          Key Install
            Key From source
          Key Usage
            Key Short underline, still a title
              Key Underline only
        ",
    );
    let items = syntax().outline(&lang("restructuredtext"), src);
    let project = &items[0];
    assert_eq!(project.range.start, Pos::new(0, 0));
    assert_eq!((project.selection_range.start, project.selection_range.end), (Pos::new(1, 1), Pos::new(1, 8)));
    let install = &project.children[0];
    assert_eq!((install.range.start, install.range.end), (Pos::new(4, 0), Pos::new(23, 11)));
    assert!(syntax().outline(&lang("restructuredtext"), "Title\n\n").is_empty());
}

#[test]
fn outline_restructuredtext_unicode_crlf_and_cached_edits() {
    use ide_core::DocId;
    use std::sync::Arc;

    let src = "=========\r\n 中文😀\r\n=========\r\n\r\n子章节\r\n------\r\n\r\nBody\r\n\r\nOther\r\n------\r\n";
    let id = DocId::next();
    let language = lang("restructuredtext");
    let cache = SyntaxCache::new(Arc::new(Syntax::new()));
    cache.open(id, &language, 0);
    let items = cache.outline(id, &language, 0, src);
    assert_eq!(items.as_ref(), &syntax().outline(&language, src));
    assert_eq!(items[0].name, "中文😀");
    assert_eq!(items[0].selection_range, Range::new(Pos::new(1, 1), Pos::new(1, 5)));
    assert_eq!(items[0].children[0].name, "子章节");
    assert_eq!(items[0].children[0].selection_range, Range::new(Pos::new(4, 0), Pos::new(4, 3)));
    assert_eq!(items[0].children[0].range.end, Pos::new(7, 4));
    assert_eq!(items[0].children[1].name, "Other");
    let edited = src.replace("子章节", "新章节😀");
    let updated = cache.outline(id, &language, 1, &edited);
    assert_eq!(updated.as_ref(), &syntax().outline(&language, &edited));
    assert_eq!(updated[0].children[0].selection_range.end, Pos::new(4, 5));
    assert_ne!(items, updated);
}

fn rust_impl_traits(src: &str) -> Vec<(String, Option<Range>)> {
    syntax().outline(&lang("rust"), src).into_iter().map(|i| (i.name, i.implements)).collect()
}

#[test]
fn outline_rust_impl_names_the_trait_in_the_header() {
    let at = |l, a, b| Some(Range::new(Pos::new(l, a), Pos::new(l, b)));
    assert_eq!(rust_impl_traits("impl<T> fmt::Display for Foo<T> {}\n")[0].1, at(0, 13, 20));
    assert_eq!(rust_impl_traits("impl<T: Clone> Shape<T> for\n    Holder<T>\nwhere T: Copy\n{}\n")[0].1, at(0, 15, 20));
    assert_eq!(rust_impl_traits("impl Trait<{ N }> for Arr {}\n")[0].1, at(0, 5, 10));
    assert_eq!(rust_impl_traits("impl Foo {}\n")[0].1, None);
}

#[test]
fn outline_rust_impl_names_the_self_type_in_the_header() {
    let text_of = |src: &str| {
        let item = syntax().outline(&lang("rust"), src).remove(0);
        let at = |r: Option<Range>| {
            r.map(|r| {
                src.lines().nth(r.start.line as usize).unwrap()[r.start.col as usize..r.end.col as usize].to_owned()
            })
        };
        (at(item.implements), at(item.self_type))
    };
    let some = |a: &str, b: &str| (Some(a.to_owned()), Some(b.to_owned()));
    assert_eq!(text_of("impl Trait<{ 2 > 1 }> for Holder {}\n"), some("Trait", "Holder"));
    let bounds = (0..12).map(|i| format!("    T: B{i},\n")).collect::<String>();
    assert_eq!(text_of(&format!("impl<T> Shape<T> for Holder<T>\nwhere\n{bounds}{{}}\n")), some("Shape", "Holder"));
    assert_eq!(text_of("impl<'a> Tr for &'a mut Foo<u8> {}\n"), some("Tr", "Foo"));
    assert_eq!(text_of("impl a::Foo<u8> {}\n"), (None, Some("Foo".to_owned())));
}

#[test]
fn merge_impl_traits_marks_server_impls_by_their_self_type() {
    let src = "trait Shape {}\nimpl<T> Shape for\n    Holder<T> {\n    fn area(&self) {}\n}\n";
    let ts = syntax().outline(&lang("rust"), src);
    let ts_impl = ts.iter().find(|i| i.implements.is_some()).unwrap();
    let mut server = ts_impl.clone();
    server.name = "impl Shape for Holder<T>".into();
    server.kind = SymbolKind::Variable;
    server.implements = None;
    server.self_type = None;
    server.selection_range = Range::new(Pos::new(2, 4), Pos::new(2, 13));
    let mut lsp = vec![server];
    crate::merge_impl_traits(&mut lsp, &ts);
    assert_eq!(lsp[0].implements, ts_impl.implements);
    assert_eq!(lsp[0].implements.unwrap().start, Pos::new(1, 8));
    assert_eq!(lsp[0].self_type, ts_impl.self_type);
    assert_eq!(lsp[0].self_type.unwrap().start, Pos::new(2, 4));
}

// ---- F# ----

const FSHARP: &str = r#"namespace Company.Product

open System
open System.IO

module Math =
    /// Shapes.
    type Shape =
        | Circle of radius: float
        | Square of float

    type Point = { X: int; Y: int }

    let (|Even|Odd|) n = if n % 2 = 0 then Even else Odd

    let (|Positive|_|) n = if n > 0 then Some n else None

    let add x y =
        let sum = x + y
        sum

    let fetch url =
        async {
            let! data = download url
            do! Async.Sleep 10
            return! parse data
        }

    let squares =
        seq {
            for i in 1 .. 10 do
                yield i * 2
        }

    type Calc(seed: int) =
        let mutable total = seed
        member this.Add(n) = total <- total + n
        member _.Total = total
        static member Zero = Calc 0
        interface IDisposable with
            member this.Dispose() = ()

    type IShape =
        abstract Area: unit -> float

    exception Bad of string

    module Inner =
        let (+++) a b = a + b

        [<Literal>]
        let Max = 10
"#;

#[test]
fn fsharp_outline_follows_namespaces_modules_and_types() {
    check_outline(
        "fsharp",
        FSHARP,
        "
        Namespace Company.Product
          Module Math
            Enum Shape
              EnumMember Circle
              EnumMember Square
            Struct Point
              Field X
              Field Y
            Function (|Even|Odd|)
            Function (|Positive|_|)
            Function add
            Function fetch
            Variable squares
            Class Calc
              Variable total
              Method Add
              Property Total
              Property Zero
              Method Dispose
            Class IShape
              Method Area
            Class Bad
            Module Inner
              Function (+++)
              Variable Max
        ",
    );
}

#[test]
fn fsharp_outline_of_a_top_level_module_and_other_type_forms() {
    check_outline(
        "fsharp",
        "module Top\n\nlet mutable count = 0\n\ntype Color =\n    | Red = 0\n    | Green = 1\n\ntype Alias = int list\n\n\
         [<Struct>]\ntype V =\n    val X: int\n    new(x) = { X = x }\n\ntype Builder() =\n    member val Auto = 1 with get, set\n\
         \nand Other = { Z: int }\n\ntype String with\n    member this.Shout() = this.ToUpper()\n\nlet main () =\n    let local = 1\n    local\n",
        "
        Module Top
          Variable count
          Enum Color
            EnumMember Red
            EnumMember Green
          TypeAlias Alias
          Class V
            Field X
            Constructor new
          Class Builder
            Property Auto
          Struct Other
            Field Z
          Namespace String
            Method Shout
          Function main
        ",
    );
}

const FSHARP_SIGNATURE: &str = r#"namespace Company.Product

module Math =
    /// Adds.
    val add: x: int -> y: int -> int
    val mutable counter: int

    type Shape =
        | Circle of radius: float
        | Square of float

    type Point = { X: int; Y: int }

    [<Sealed>]
    type Calc =
        new: seed: int -> Calc
        member Add: int -> int
        member Total: int
        static member Zero: Calc

    exception Bad of string

    module Inner =
        val pi: float
"#;

#[test]
fn fsharp_signature_files_use_the_signature_grammar() {
    check_outline(
        "fsharp.signature",
        FSHARP_SIGNATURE,
        "
        Namespace Company.Product
          Module Math
            Function add
            Variable counter
            Enum Shape
              EnumMember Circle
              EnumMember Square
            Struct Point
              Field X
              Field Y
            Class Calc
              Constructor new
              Method Add
              Property Total
              Property Zero
            Class Bad
            Module Inner
              Variable pi
        ",
    );
    let g = syntax().grammar(&lang("fsharp.signature")).unwrap();
    assert!(!parse(&g.language, FSHARP_SIGNATURE, None).unwrap().root_node().has_error());
}

#[test]
fn fsharp_scripts_with_directives_parse_cleanly() {
    let src = "#r \"nuget: Newtonsoft.Json, 13.0.3\"\n#load \"helpers.fsx\"\n#I \"lib\"\n\nopen Newtonsoft.Json\n\n\
               let greet name = printfn \"Hello %s\" name\n\ngreet \"world\"\n";
    let g = syntax().grammar(&lang("fsharp")).unwrap();
    assert!(!parse(&g.language, src, None).unwrap().root_node().has_error());
    check_outline("fsharp", src, "Function greet");
}

#[test]
fn fsharp_symbols_carry_their_container() {
    let t = tags("fsharp", FSHARP);
    assert!(has_tag(&t, "Math", SymbolKind::Module, Some("Company.Product")), "{t:?}");
    assert!(has_tag(&t, "add", SymbolKind::Function, Some("Math")), "{t:?}");
    assert!(has_tag(&t, "(|Even|Odd|)", SymbolKind::Function, Some("Math")), "{t:?}");
    assert!(has_tag(&t, "Add", SymbolKind::Method, Some("Calc")), "{t:?}");
    assert!(has_tag(&t, "Circle", SymbolKind::EnumMember, Some("Shape")), "{t:?}");
    // Locals are not symbols.
    assert!(!t.iter().any(|(n, ..)| n == "sum" || n == "data"), "{t:?}");
    let t = tags("fsharp.signature", FSHARP_SIGNATURE);
    assert!(has_tag(&t, "add", SymbolKind::Function, Some("Math")), "{t:?}");
}

#[test]
fn fsharp_folds_layout_blocks_computation_expressions_and_comments() {
    let src = "open System\nopen System.IO\n\n(*\n  header\n*)\nmodule M =\n    type R =\n        { X: int\n          Y: int }\n\n    \
               let fetch url =\n        async {\n            let! d = download url\n            return d\n        }\n\n    \
               let pick x =\n        match x with\n        | 1 -> \"a\"\n        | _ -> \"b\"\n";
    let f = folds("fsharp", src);
    assert!(f.contains(&(0, 1, FoldKind::Imports)), "{f:?}");
    assert!(f.contains(&(3, 5, FoldKind::Comment)), "{f:?}");
    for start in [6, 7, 11, 12, 17, 18] {
        assert!(f.iter().any(|(s, ..)| *s == start), "no fold at line {start}: {f:?}");
    }
    let f = folds("fsharp.signature", FSHARP_SIGNATURE);
    for start in [2, 7, 13] {
        assert!(f.iter().any(|(s, ..)| *s == start), "no fold at line {start}: {f:?}");
    }
}

#[test]
fn fsharp_highlights_declarations_in_sources_and_signatures() {
    for (id, src) in [("fsharp", FSHARP), ("fsharp.signature", FSHARP_SIGNATURE)] {
        let h = syntax().highlights(&lang(id), src).unwrap_or_else(|| panic!("no highlights for {id}"));
        assert!(!h.data.is_empty(), "{id}");
    }
}

#[test]
fn fsharp_incomplete_and_unicode_code_stays_usable() {
    // While typing: an unfinished binding must not lose the declarations before it.
    let outline = render(&syntax().outline(&lang("fsharp"), "module M\n\nlet done_ x = x\n\nlet unfinished =\n"));
    assert!(outline.contains("Function done_"), "{outline}");
    // UTF-16 columns after a surrogate pair, CRLF line endings, backticked names.
    let items =
        syntax().outline(&lang("fsharp"), "module M\r\n\r\nlet (* 😀 *) after x = x\r\nlet ``has spaces`` () = 1\r\n");
    let module = &items[0];
    assert_eq!(module.children[0].name, "after");
    assert_eq!(module.children[0].selection_range.start, Pos::new(2, 13));
    assert_eq!(module.children[1].name, "has spaces");
}

#[test]
fn fsharp_large_file_stays_responsive() {
    let mut src = String::from("module Big\n\n");
    for i in 0..4000 {
        src.push_str(&format!("let f{i} x =\n    match x with\n    | 0 -> {i}\n    | n -> n + 1\n\n"));
    }
    let started = std::time::Instant::now();
    let outline = syntax().outline(&lang("fsharp"), &src);
    let folds = folds("fsharp", &src);
    let elapsed = started.elapsed();
    assert_eq!(outline[0].children.len(), 4000);
    assert!(folds.len() >= 4000);
    println!("fsharp large file: {} bytes, outline + folding in {elapsed:?}", src.len());
    // Debug builds on a loaded CI machine; the point is that it is not quadratic.
    assert!(elapsed < std::time::Duration::from_secs(20), "{elapsed:?}");
}

const CFML_TAG_COMPONENT: &str = include_str!("../../../../fixtures/cfml/Tag.cfc");
const CFML_SCRIPT_COMPONENT: &str = include_str!("../../../../fixtures/cfml/Script.cfc");
const CFML_TEMPLATE: &str = include_str!("../../../../fixtures/cfml/index.cfm");

#[test]
fn cfml_outline_tag_component() {
    check_outline(
        "cfml",
        CFML_TAG_COMPONENT,
        "
        Class Greeter
          Property greeting
          Constructor init
          Method greet
        ",
    );
}

#[test]
fn cfml_outline_script_component_comes_from_the_cfscript_grammar() {
    check_outline(
        "cfml",
        CFML_SCRIPT_COMPONENT,
        "
        Class Users
          Property datasource
          Constructor init
          Method findAll
          Method log
        ",
    );
}

#[test]
fn cfml_outline_cfscript_block_in_a_template() {
    let outline = syntax().outline(&lang("cfml"), CFML_TEMPLATE);
    assert_eq!(render(&outline), "Function render\n");
    assert_eq!(outline[0].selection_range.start, Pos { line: 3, col: 13 });
}

#[test]
fn cfml_outline_nests_a_cfscript_function_in_the_tag_component() {
    let src = "<cfcomponent name=\"Box\">\n<cfscript>\nfunction open() {}\n</cfscript>\n</cfcomponent>\n";
    check_outline(
        "cfml",
        src,
        "
        Class Box
          Method open
        ",
    );
}

#[test]
fn cfml_tags_include_script_declarations_in_document_coordinates() {
    let found = syntax().tags(&lang("cfml"), CFML_SCRIPT_COMPONENT);
    let find_all = found.iter().find(|t| t.name == "findAll").expect("findAll is indexed");
    assert_eq!(find_all.container.as_deref(), Some("Users"));
    assert_eq!(find_all.range.start.line, 8);
    assert!(has_tag(&tags("cfml", CFML_TEMPLATE), "render", SymbolKind::Function, None));
}

#[test]
fn cfml_folding_covers_tag_blocks_and_script_bodies() {
    let region = FoldKind::Region;
    assert_eq!(folds("cfml", CFML_TAG_COMPONENT), vec![(4, 8, region), (10, 17, region), (12, 16, region)]);
    assert_eq!(
        folds("cfml", CFML_SCRIPT_COMPONENT),
        vec![(0, 15, region), (3, 6, region), (8, 10, region), (12, 14, region)]
    );
    assert_eq!(
        folds("cfml", CFML_TEMPLATE),
        vec![(2, 6, region), (3, 5, region), (8, 17, region), (9, 16, region), (10, 12, region), (13, 15, region)]
    );
}

#[test]
fn cfml_survives_unclosed_and_mismatched_tags() {
    for src in [
        "<cfcomponent>\n<cffunction name=\"a\">\n<cfif x>\n",
        "<cffunction name=\"a\"></cfif></cffunction>\n",
        "<cfscript>\nfunction broken( {\n",
        "component {\nfunction f() {\n",
        "<cfquery name=\"q\">SELECT",
    ] {
        let _ = syntax().outline(&lang("cfml"), src);
        let _ = syntax().folding(&lang("cfml"), src);
        let _ = syntax().tags(&lang("cfml"), src);
    }
}

fn script_ranges(id: &str, src: &str) -> Vec<(String, String)> {
    let units: Vec<u16> = src.encode_utf16().collect();
    syntax()
        .script_ranges(&lang(id), src)
        .chunks(2)
        .map(|pair| {
            let range = pair[0] as usize..pair[1] as usize;
            (String::from_utf16(&units[range.clone()]).unwrap().trim().to_owned(), format!("{range:?}"))
        })
        .collect()
}

#[test]
fn cfml_script_ranges_cover_cfscript_blocks_and_script_components() {
    let page = "<cfset a = 1>\n<cfscript>\n  b = 2;\n</cfscript>\n<p>é 😀</p>\n<cfscript>c = 3;</cfscript>\n";
    let found: Vec<String> = script_ranges("cfml", page).into_iter().map(|(text, _)| text).collect();
    assert_eq!(found, ["b = 2;", "c = 3;"]);

    let component = "component {\n  function f() {}\n}\n";
    let found = script_ranges("cfml", component);
    assert_eq!(found.len(), 1);
    assert!(found[0].0.starts_with("component {"), "{found:?}");
}

#[test]
fn script_ranges_are_empty_outside_cfml_and_for_tag_only_pages() {
    assert!(script_ranges("cfml", "<cfset a = 1>\n<cfoutput>#a#</cfoutput>\n").is_empty());
    assert!(script_ranges("cfscript", "function f() {}\n").is_empty());
    assert!(script_ranges("html", "<script>var a = 1;</script>\n").is_empty());
}

#[test]
fn cfml_script_ranges_are_utf16_offsets_after_multibyte_text() {
    let page = "<p>😀</p><cfscript>x = 1;</cfscript>";
    let units: Vec<u16> = page.encode_utf16().collect();
    let ranges = syntax().script_ranges(&lang("cfml"), page);
    assert_eq!(ranges.len(), 2);
    assert_eq!(String::from_utf16(&units[ranges[0] as usize..ranges[1] as usize]).unwrap(), "x = 1;");
}

#[test]
fn spelling_ignores_string_content_left_by_error_recovery() {
    // Error recovery can leave a parentless `string_content` running to the end
    // of the file (Kotlin 2.2 `$$"…"` interpolation that the grammar doesn't
    // support yet, or a string that is still being typed); the code after it
    // must not be spell-checked as string text.
    let dollar = "class A {\n    @Value($$\"${demo.kafka.topic}\")\n    private lateinit var topic: String\n}\n";
    let parts: String = syntax()
        .spelling_regions(&lang("kotlin"), dollar)
        .unwrap()
        .iter()
        .filter(|r| r.kind == SpellingKind::String)
        .map(|r| &dollar[r.start..r.end])
        .collect();
    assert!(!parts.contains("lateinit") && !parts.contains("topic"), "{parts}");

    let unclosed = "class A {\n    val x = \"unclosed\n    private lateinit var topic: String\n}\n";
    let parts: String = syntax()
        .spelling_regions(&lang("kotlin"), unclosed)
        .unwrap()
        .iter()
        .filter(|r| r.kind == SpellingKind::String)
        .map(|r| &unclosed[r.start..r.end])
        .collect();
    assert!(!parts.contains("lateinit") && !parts.contains("topic"), "{parts}");

    // A healthy tree still checks the string's contents.
    let healthy = "class A {\n    val x = \"mesage wrng\"\n    private lateinit var topic: String\n}\n";
    let parts: String = syntax()
        .spelling_regions(&lang("kotlin"), healthy)
        .unwrap()
        .iter()
        .filter(|r| r.kind == SpellingKind::String)
        .map(|r| &healthy[r.start..r.end])
        .collect();
    assert!(parts.contains("mesage") && parts.contains("wrng"), "{parts}");

    // So does the text of a literal that isn't called a string.
    let heredoc = "<?php\n$x = <<<EOT\nmesage wrng\nEOT;\n";
    let parts: String = syntax()
        .spelling_regions(&lang("php"), heredoc)
        .unwrap()
        .iter()
        .filter(|r| r.kind == SpellingKind::String)
        .map(|r| &heredoc[r.start..r.end])
        .collect();
    assert!(parts.contains("mesage") && parts.contains("wrng"), "{parts}");
}

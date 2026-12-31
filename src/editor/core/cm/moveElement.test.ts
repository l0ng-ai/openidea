import { describe, expect, it } from "vitest";
import { EditorSelection, type Extension } from "@codemirror/state";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorView } from "@codemirror/view";
import { parsedState } from "@/test/parsedState";
import { findLanguageDescription, loadSupport } from "./languages";
import { elementSwap, moveElementLeft, moveElementRight } from "./moveElement";

/** `|` marks the caret; returns the text (with caret) after running `cmd`. */
function run(text: string, cmd: typeof moveElementLeft, extensions: Extension = []): string {
  const pos = text.indexOf("|");
  const view = new EditorView({
    state: parsedState({ doc: text.replace("|", ""), selection: EditorSelection.cursor(pos), extensions }),
  });
  cmd(view);
  const head = view.state.selection.main.head;
  const doc = view.state.doc.toString();
  view.destroy();
  return doc.slice(0, head) + "|" + doc.slice(head);
}

describe("Move Element Left / Right", () => {
  it("swaps call arguments, keeping the caret in the moved one", () => {
    expect(run("f(a|lpha, b)", moveElementRight)).toBe("f(b, a|lpha)");
    expect(run("f(alpha, b|eta)", moveElementLeft)).toBe("f(b|eta, alpha)");
  });

  it("moves a nested call within the enclosing list", () => {
    expect(run("f(g(|x), y)", moveElementRight)).toBe("f(y, g(|x))");
  });

  it("ignores commas in strings and nested brackets", () => {
    expect(run('f("a, b", [1, 2], |c)', moveElementLeft)).toBe('f("a, b", |c, [1, 2])');
  });

  it("does nothing at the end of the list", () => {
    expect(run("f(a, |b)", moveElementRight)).toBe("f(a, |b)");
  });

  it("works across lines", () => {
    expect(run("[\n  one,\n  |two,\n]", moveElementLeft)).toBe("[\n  |two,\n  one,\n]");
  });

  describe("in a language", () => {
    const left = async (language: string, text: string) =>
      run(text, moveElementLeft, await LanguageDescription.matchLanguageName(languages, language)!.load());

    it.each([
      [
        "Java",
        "class A { void f(Map<String, List<Integer>> m, int |x) {} }",
        "class A { void f(int |x, Map<String, List<Integer>> m) {} }",
      ],
      ["TypeScript", "f(new Map<string, () => void>(), |x)", "f(|x, new Map<string, () => void>())"],
      ["TypeScript", 'function f(m: Record<"a", { b: 1 }>, |x) {}', 'function f(|x, m: Record<"a", { b: 1 }>) {}'],
      ["C++", "void f(std::map<int, char> m, int |x);", "void f(int |x, std::map<int, char> m);"],
      ["Rust", "fn f(m: HashMap<String, i32>, |x: i32) {}", "fn f(|x: i32, m: HashMap<String, i32>) {}"],
      [
        "Kotlin",
        "fun f(m: Map<String, (Int) -> Unit>, |x: Int) {}",
        "fun f(|x: Int, m: Map<String, (Int) -> Unit>) {}",
      ],
      [
        "C#",
        "void F(Dictionary<string, List<int>> m, int |x) {}",
        "void F(int |x, Dictionary<string, List<int>> m) {}",
      ],
    ])("keeps type arguments together in %s", async (language, before, after) => {
      expect(await left(language, before)).toBe(after);
    });

    it("moves the whole parameter from inside its type arguments", async () => {
      expect(await left("Java", "class A { void f(int x, Map<String, |Integer> m) {} }")).toBe(
        "class A { void f(Map<String, |Integer> m, int x) {} }",
      );
    });

    it.each(["Java", "TypeScript", "Rust", "Kotlin", "C#"])("still separates comparisons in %s", async (language) => {
      expect(await left(language, "f(a < b, c > |d)")).toBe("f(c > |d, a < b)");
      expect(await left(language, "f(a<b, c>|d)")).toBe("f(c>|d, a<b)");
    });

    it("keeps a JSX element together", async () => {
      expect(await left("TSX", "f(<b a={[1, 2]}>x, y</b>, |z)")).toBe("f(|z, <b a={[1, 2]}>x, y</b>)");
      expect(await left("TSX", "x = (<a/>, <b/>|);")).toBe("x = (<b/>|, <a/>);");
    });

    it("does not read a Rust lifetime as a string", async () => {
      expect(await left("Rust", "fn f<'a>(x: &'a str, y: &'a str, |z: i32) {}")).toBe(
        "fn f<'a>(x: &'a str, |z: i32, y: &'a str) {}",
      );
    });

    it("reads comparisons without spaces in a stream-parsed language", async () => {
      expect(await left("Kotlin", "f(a<b, c>=|d)")).toBe("f(c>=|d, a<b)");
      expect(await left("Kotlin", "f(a<b, c>-1, |e)")).toBe("f(a<b, |e, c>-1)");
      expect(await left("Kotlin", "f(x, g(a<b), c>(d), |e)")).toBe("f(x, g(a<b), |e, c>(d))");
    });

    it.each(["TypeScript", "C++", "Kotlin"])("separates comparisons that resemble a generic call in %s", async (l) => {
      expect(await left(l, "f(i < n && x, j > (d), |e)")).toBe("f(i < n && x, |e, j > (d))");
      expect(await left(l, "f(i<10, j>(d), |e)")).toBe("f(i<10, |e, j>(d))");
      expect(await left(l, "f(i<n, j>-1, |e)")).toBe("f(i<n, |e, j>-1)");
    });

    it("keeps type arguments on their own lines together", async () => {
      expect(await left("TypeScript", "function f(m: Map<\n  string,\n  number\n>, |x) {}")).toBe(
        "function f(|x, m: Map<\n  string,\n  number\n>) {}",
      );
    });

    it("ignores quotes, commas and brackets in comments", async () => {
      expect(await left("Python", "f(a, # don't, (stop\n  b, |c)")).toBe("f(a, # don't, (stop\n  |c, b)");
      expect(await left("Kotlin", "f(a, /* don't, stop */ b, |c)")).toBe("f(a, |c, /* don't, stop */ b)");
      expect(await left("Kotlin", "// f(a, |b)")).toBe("// f(|b, a)");
    });

    it.each([
      ["JavaScript", "[\n  a,\n  |b // second\n]", "[\n  |b,\n  a // second\n]"],
      ["Kotlin", "f(\n  a,\n  |b // second\n)", "f(\n  |b,\n  a // second\n)"],
      ["Python", "[\n  a,  # first\n  |b  # second\n]", "[\n  |b,  # first\n  a  # second\n]"],
      ["Rust", "f(\n  a // first\n  , |b)", "f(\n  |b // first\n  , a)"],
      ["Java", "f(\n  a,\n  |b /* second */ // last\n)", "f(\n  |b /* second */,\n  a // last\n)"],
      ["Go", "f(\n  a,\n  |b,\n  // c,\n)", "f(\n  |b,\n  a,\n  // c,\n)"],
      ["Go", "f(\n  a, // see (*T).Close\n  |b,\n)", "f(\n  |b, // see (*T).Close\n  a,\n)"],
      ["Lua", "f(\n  a, -- one\n  |b -- two\n)", "f(\n  |b, -- one\n  a -- two\n)"],
      ["PHP", "<?php f(\n  a, # one\n  |b # two\n);", "<?php f(\n  |b, # one\n  a # two\n);"],
      ["TypeScript", "f( // all\n  a, // first\n  |b, // second\n)", "f( // all\n  |b, // first\n  a, // second\n)"],
    ])("leaves a comment at the end of a line in place in %s", async (language, before, after) => {
      expect(await left(language, before)).toBe(after);
    });

    it.each(["JavaScript", "Kotlin", "C#"])("does not take a comment for an element in %s", async (language) => {
      const extensions = await LanguageDescription.matchLanguageName(languages, language)!.load();
      const text = "f(\n  a,\n  |b,\n  // c,\n)";
      expect(run(text, moveElementRight, extensions)).toBe(text);
    });

    it.each(["JavaScript", "Kotlin", "C#"])("moves the comments that belong to an element in %s", async (language) => {
      expect(await left(language, "f(a /* x */, /* y */ |b /* z */)")).toBe("f(/* y */ |b /* z */, a /* x */)");
      expect(await left(language, "f(\n  // one\n  a, // 1\n  // two\n  |b // 2\n)")).toBe(
        "f(\n  // two\n  |b, // 1\n  // one\n  a // 2\n)",
      );
      expect(await left(language, "f(a, /* y,\n  z */ |b)")).toBe("f(/* y,\n  z */ |b, a)");
    });

    it.each([
      ["Lua", "--[[ y\n z ]]"],
      ["Julia", "#= y\n z =#"],
      ["PowerShell", "<# y\n z #>"],
      ["Rust", "/* x /* n */ y\n z */"],
      ["Kotlin", "/* y\n // c,\n */"],
      ["Java", "/* y\n // c,\n */"],
    ])("moves a block comment of several lines whole in %s", async (language, comment) => {
      expect(await left(language, `f(a, ${comment} |b)`)).toBe(`f(${comment} |b, a)`);
      expect(await left(language, `f(\n  a,\n  |b ${comment}\n)`)).toBe(`f(\n  |b ${comment},\n  a\n)`);
    });

    it.each(["JavaScript", "Kotlin", "C#"])("ignores an unpaired bracket in a comment in %s", async (language) => {
      expect(await left(language, "f(a, // (one\n  b, |c)")).toBe("f(a, // (one\n  |c, b)");
      expect(await left(language, "f(a, |b, // 1)\n  c)")).toBe("f(|b, a, // 1)\n  c)");
      expect(await left(language, "f(a, b, // (on|e, two\n  c)")).toBe("f(b|, a, // (one, two\n  c)");
    });

    it("keeps a trailing Rust lifetime in the element", async () => {
      expect(await left("Rust", "fn f() -> Foo<(u8, &|'a\n)> {}")).toBe("fn f() -> Foo<(&|'a, u8\n)> {}");
    });

    it.each([
      ["Java", 'f("""\n a, b\n""", |c)', 'f(|c, """\n a, b\n""")'],
      ["YAML", 'x: ["a, b", |c]', 'x: [|c, "a, b"]'],
      ["SQL", 'insert into t ("a,b", |c)', 'insert into t (|c, "a,b")'],
      ["Go", "f(',', |c)", "f(|c, ',')"],
      ["JavaScript", "f(css`transition: a 1s, b 2s`, |c)", "f(|c, css`transition: a 1s, b 2s`)"],
      ["C#", 'F($"{x,5}", |y)', 'F(|y, $"{x,5}")'],
      ["Markdown", '`f("a, b", |c)`', '`f(|c, "a, b")`'],
      ["Properties files", "x=[a, |b]", "x=[|b, a]"],
    ])("keeps quoted text whole in %s", async (language, before, after) => {
      expect(await left(language, before)).toBe(after);
    });

    it.each([
      ["JavaScript", "/,/"],
      ["TypeScript", '/["(]/g'],
      ["JavaScript", "`${a ? `x` : `y, z`}`"],
      ["JavaScript", "`\\(${a}, `"],
      ["Python", '"""a "b, c" (d"""'],
      ["Python", "'''don't, \"x\"'''"],
      ["Python", 'f"""{x!r:>{w}}, "y"""'],
      ["Java", '"""\n it\'s "a, (b"\n"""'],
      ["Go", "`C:\\`"],
      ["Go", "'('"],
      ["Rust", 'r#"a"b, (c"#'],
      ["Rust", 'r"C:\\"'],
      ["C++", 'R"(a", (b)"'],
      ["C++", "1'000"],
      ["C#", '@"C:\\"'],
      ["C#", '$"{x["a, b"]}, c"'],
      ["Kotlin", '"""a "b, (c" d"""'],
      ["Kotlin", '"${g("a, b")}, c"'],
      ["Kotlin", "'('"],
      ["Swift", '#"a "b, (c" d"#'],
      ["Ruby", "%q(a, 'b)"],
      ["Ruby", "/,/"],
      ["Lua", "[[a, 'b]]"],
      ["SQL", "'C:\\'"],
    ])("moves an element past a literal in %s: %s", async (language, literal) => {
      const [start, end] = { Go: ["package a\nvar x = ", ""], Java: ["class A { int x = ", "; }"] }[language] ?? [
        "",
        "",
      ];
      const extensions = (await loadSupport(findLanguageDescription(language, "")!))!;
      const text = (list: string) => `${start}f(${list})${end}`;
      expect(run(text(`${literal}, |c`), moveElementLeft, extensions)).toBe(text(`|c, ${literal}`));
      expect(run(text(`|c, ${literal}`), moveElementRight, extensions)).toBe(text(`${literal}, |c`));
    });

    it("moves an element inside a template literal's interpolation", async () => {
      expect(await left("JavaScript", "f(`(${g(a, |b)}, `, c)")).toBe("f(`(${g(|b, a)}, `, c)");
    });

    it.each([
      ["Kotlin", 'f("g(a, |b)", c)', 'f("g(|b, a)", c)'],
      ["Kotlin", 'q(db, "values ($a, |$b)")', 'q(db, "values (|$b, $a)")'],
      ["Kotlin", "g(z, \"f('${a}', |'${b}')\")", "g(z, \"f(|'${b}', '${a}')\")"],
      ["Kotlin", 'q(db, "values (${a}, ${|b})")', 'q(db, "values (${|b}, ${a})")'],
      ["Kotlin", 'g(z, """f(a,\n b, |c)""")', 'g(z, """f(a,\n |c, b)""")'],
      ["C#", 'f(a, $"insert ({b}, {|c})", d)', 'f(a, $"insert ({|c}, {b})", d)'],
      ["Shell", 'echo "f($a, |$b)"', 'echo "f(|$b, $a)"'],
      ["Kotlin", 'f(a, "b (|c", d)', 'f("b (|c", a, d)'],
      ["Kotlin", `q("insert into $t values ('$a', |'$b')")`, `q("insert into $t values (|'$b', '$a')")`],
      ["Kotlin", `q("values ('$a', 1), ('$b', |2)")`, `q("values ('$a', 1), (|2, '$b')")`],
    ])("moves the elements of a list inside a string in %s", async (language, before, after) => {
      expect(await left(language, before)).toBe(after);
    });

    it.each(["$base/items", "${base}/a, b", "id = ('$a')", "$a ['$b']"])(
      "keeps an interpolated string whole in Kotlin: %s",
      async (string) => {
        expect(await left("Kotlin", `f("${string}", b, |c)`)).toBe(`f("${string}", |c, b)`);
        expect(await left("Kotlin", `f("${string}", |c)`)).toBe(`f(|c, "${string}")`);
      },
    );

    it("skips an escaped bracket in Markdown", async () => {
      expect(await left("Markdown", "(a \\(b, |c)")).toBe("(|c, a \\(b)");
    });

    it("does not read divisions as a regular expression in Ruby", async () => {
      expect(await left("Ruby", "f(w / 2, h / 2, |c)")).toBe("f(w / 2, |c, h / 2)");
      expect(await left("Ruby", "f(w / (a), (h / 2), |c)")).toBe("f(w / (a), |c, (h / 2))");
      expect(await left("Ruby", "f('a' / 'b', größe / 2, |c)")).toBe("f('a' / 'b', |c, größe / 2)");
    });

    it("reads an apostrophe inside a word as text", async () => {
      expect(await left("YAML", "x: [it's, |b, c]")).toBe("x: [|b, it's, c]");
      expect(await left("Haskell", "f(x', |b, c)")).toBe("f(|b, x', c)");
    });

    /** With the parser the editor uses. */
    const move = async (language: string, text: string, cmd: typeof moveElementLeft) =>
      run(text, cmd, (await loadSupport(findLanguageDescription(language, "")!))!);

    it.each([
      ["Java", "class A { void f() {\n  int i, |e;\n  int[] buf = {}, p;\n} }"],
      ["Java", "class A { int a, |b; int c, d; }"],
      ["JavaScript", "function f() {\n  let a = 1, |b = 2;\n  let c, d;\n}"],
      ["JavaScript", "if (x) {\n  let a = 1, |b = 2\n  let c, d\n}"],
      ["C++", "void f() {\n  int i, |e;\n  char buf[1024], *p;\n}"],
      ["C++", "struct A { int a, |b; int c, d; };"],
      ["Go", "package a\nfunc f() {\n  a, |b := g()\n  c, d = d, c\n}"],
      ["Go", "package a\ntype T struct {\n  a, |b int\n  c, d string\n}"],
      ["Go", "package a\nvar (\n  a, |b int\n  c, d string\n)"],
      ["PHP", "<?php class A { use B, |C; const D = 1, E = 2; }"],
      ["CSS", "a { transition: b 1s; |font: d, e }"],
      ["Rust", "fn f() { let a = b::<c, |d>(); let (e, g) = h; }"],
      ["C#", "void F() {\n  int i, |e;\n  int c, d;\n}"],
      ["C#", "namespace N {\n  class A : B, C {\n    int |x;\n  }\n}"],
      ["C#", "namespace N\n{\n  class A : B, C\n  {\n    int |x;\n  }\n  class D : E, F { }\n}"],
      ["C#", "[X]\npublic class A :\n  B,\n  |C\n{\n}"],
      ["C#", "namespace N {\n  /// <summary>a, b</summary>\n  [X] class A : B, C {\n    int |x;\n  }\n}"],
      ["C++", "void f() { int i, |*p = &a; }"],
      ["Groovy", "def f = { a, |b -> c }"],
      ["Dart", "void f() {\n  int i, |e;\n  int c, d;\n}"],
      ["Kotlin", "class M {\n  class A : B, C {\n    val |x = 1\n  }\n  class D : E, F\n}"],
      ["Kotlin", "val f = { a, |b -> a + b }"],
      ["Kotlin", "when (x) {\n  1, |2 -> a()\n  3, 4 -> b()\n}"],
      ["Swift", "switch x {\ncase .a, |.b:\n  f()\n}"],
      ["Swift", "enum A { case b, |c }"],
      ["Ruby", "x.each { puts a, |b }"],
      ["Ruby", "b.each {\n  p c, |d\n}"],
      ["Perl", "if ($x) { print $a, |$b }"],
      ["PowerShell", "if ($x) { $a = 1, |2 }"],
      ["R", "f <- function(x) {\n  a, |b\n}"],
      ["Shell", "f() {\n  echo a, |b\n}"],
      ["Groovy", "x.each { a, |b -> c }"],
      ["Scala", "x match {\n  case A =>\n    val a, |b = 1\n}"],
    ])("leaves the statements of a block alone in %s: %s", async (language, text) => {
      expect(await move(language, text, moveElementLeft)).toBe(text);
      expect(await move(language, text, moveElementRight)).toBe(text);
    });

    it("leaves block parameters alone in Ruby", async () => {
      const ruby = (await loadSupport(findLanguageDescription("Ruby", "")!))!;
      const state = parsedState({ doc: "x.each { |a, b| puts a }", extensions: ruby });
      expect(elementSwap(state, 13, -1)).toBeNull();
      expect(elementSwap(state, 10, 1)).toBeNull();
    });

    it.each([
      ["JavaScript", "f(a, () => { let b, |c; let d, e; })", "f(() => { let b, |c; let d, e; }, a)"],
      ["Kotlin", "f(a, { b, |c -> b })", "f({ b, |c -> b }, a)"],
      ["C#", "f(a, () => { int b, |c; int d, e; })", "f(() => { int b, |c; int d, e; }, a)"],
    ])("moves the argument a block is in from inside the block in %s", async (language, before, after) => {
      expect(await move(language, before, moveElementLeft)).toBe(after);
    });

    it.each([
      ["JavaScript", "x = { a: 1, |b() { c; } }", "x = { |b() { c; }, a: 1 }"],
      ["JavaScript", "import { a, |b } from 'c'", "import { |b, a } from 'c'"],
      ["TypeScript", "enum A { B, |C }", "enum A { |C, B }"],
      ["Java", "enum A { B, |C; void f() {} }", "enum A { |C, B; void f() {} }"],
      ["Java", "class A { int[] a = { 1, |2 }; }", "class A { int[] a = { |2, 1 }; }"],
      ["C++", "int a[] = { 1, |2 };", "int a[] = { |2, 1 };"],
      ["Rust", "struct A { b: C, |d: E }", "struct A { |d: E, b: C }"],
      ["Rust", "fn f() { match x { A => 1, |B => 2 } }", "fn f() { match x { |B => 2, A => 1 } }"],
      ["Rust", "use a::{b, |c};", "use a::{|c, b};"],
      ["Go", "package a\nvar x = T{a: 1, |b: 2}", "package a\nvar x = T{|b: 2, a: 1}"],
      ["Python", "x = {a: 1, |b: 2}", "x = {|b: 2, a: 1}"],
      ["C#", "var x = new A(1) { B = 1, |C = 2 };", "var x = new A(1) { |C = 2, B = 1 };"],
      ["C#", "x = y switch { int a => 1, |_ => 2 };", "x = y switch { |_ => 2, int a => 1 };"],
      ["C#", "enum A\n{\n  [B]\n  C,\n  [D]\n  |E\n}", "enum A\n{\n  [D]\n  |E,\n  [B]\n  C\n}"],
      ["Kotlin", "enum class A {\n  B, |C;\n  fun f() = 1\n}", "enum class A {\n  |C, B;\n  fun f() = 1\n}"],
      ["Dart", "void f({int a, int |b}) {}", "void f({int |b, int a}) {}"],
      ["Ruby", "x = { a: 1, |b: 2 }", "x = { |b: 2, a: 1 }"],
      ["Scala", "import a.{b, |c}", "import a.{|c, b}"],
      [
        "Lua",
        "x = {\n  a = function()\n    b()\n    c()\n  end,\n  |d = 1,\n}",
        "x = {\n  |d = 1,\n  a = function()\n    b()\n    c()\n  end,\n}",
      ],
      ["C#", "x = new List<A>() { new A(1), |new A(2) };", "x = new List<A>() { |new A(2), new A(1) };"],
      [
        "C#",
        "x = new A\n{\n  B = from a in c\n    where a.d\n    select a,\n  |E = 1\n};",
        "x = new A\n{\n  |E = 1,\n  B = from a in c\n    where a.d\n    select a\n};",
      ],
      ["C#", 'f("class", new[] { a, |b });', 'f("class", new[] { |b, a });'],
      [
        "Haskell",
        "data M = M { run :: Int -> String, |name :: String }",
        "data M = M { |name :: String, run :: Int -> String }",
      ],
      ["Dart", "x = {\n  if (a)\n    'b': 1,\n  |'c': 2\n};", "x = {\n  |'c': 2,\n  if (a)\n    'b': 1\n};"],
      ["Dart", "x = switch (s) { A q => 1, |B c => 2 };", "x = switch (s) { |B c => 2, A q => 1 };"],
      [
        "Ruby",
        "x = {\n  a: lambda do\n    b\n    c\n  end,\n  |d: 1\n}",
        "x = {\n  |d: 1,\n  a: lambda do\n    b\n    c\n  end\n}",
      ],
      ["Ruby", 'return { "a" => 1, |"b" => 2 }', 'return { |"b" => 2, "a" => 1 }'],
      ["Lua", 'return {\n  require "a",\n  |require "b"\n}', 'return {\n  |require "b",\n  require "a"\n}'],
      ["Julia", "g(k, plot(x, |y; label=1))", "g(k, plot(|y, x; label=1))"],
      [
        "Kotlin",
        "enum class A(\n  val x: Int,\n) {\n  B(1), |C(2);\n  fun f() = 1\n}",
        "enum class A(\n  val x: Int,\n) {\n  |C(2), B(1);\n  fun f() = 1\n}",
      ],
      ["Kotlin", 'f("{a, |b}")', 'f("{|b, a}")'],
      ["Groovy", "enum A { B, |C }", "enum A { |C, B }"],
      ["HTML", "<p>(x, a&nbsp;b, |c)</p>", "<p>(x, |c, a&nbsp;b)</p>"],
      ["Octave", "x = {1, |2, 3; 4, 5, 6};", "x = {|2, 1, 3; 4, 5, 6};"],
      ["Clojure", "(foo {a b, |c d})", "(foo {|c d, a b})"],
      ["LaTeX", "\\cite {a b, |c}", "\\cite {|c, a b}"],
      ["JavaScript", '{ "a": 1, |"b": 2 }', '{ |"b": 2, "a": 1 }'],
      ["Astro", "<Foo style={{ a: 'b', |c: 'd' }} />", "<Foo style={{ |c: 'd', a: 'b' }} />"],
      ["Astro", "<a define:vars={{ c, |d }}/>", "<a define:vars={{ |d, c }}/>"],
      ["TypeScript", "interface A { a: B, |c: D, e: F; }", "interface A { |c: D, a: B, e: F; }"],
      ["TSX", "x = <p>{t} (R&amp;D, |Sales)</p>;", "x = <p>{t} (|Sales, R&amp;D)</p>;"],
      ["YAML", "x: [a;b, |c]", "x: [|c, a;b]"],
      ["YAML", "x: {a: b;c=d, |e: f}", "x: {|e: f, a: b;c=d}"],
      ["Julia", "format(a, |b, c; k=1)", "format(|b, a, c; k=1)"],
      ["C#", "class A { enum B { C, |D } }", "class A { enum B { |D, C } }"],
      ["C#", 'class A { string[] B => new[] { "c", |"d" }; }', 'class A { string[] B => new[] { |"d", "c" }; }'],
      ["C#", "x = record with { B = 1, |C = 2 };", "x = record with { |C = 2, B = 1 };"],
      [
        "Kotlin",
        "enum class A(val a: Int,\n  val b: Int) :\n  D {\n  B(1, 2), |C(3, 4)\n}",
        "enum class A(val a: Int,\n  val b: Int) :\n  D {\n  |C(3, 4), B(1, 2)\n}",
      ],
      [
        "Dart",
        "enum A\n    implements D {\n  b, |c;\n  final int x = 1;\n}",
        "enum A\n    implements D {\n  |c, b;\n  final int x = 1;\n}",
      ],
      ["Groovy", "int[] a = { 1, |2 }", "int[] a = { |2, 1 }"],
      ["Groovy", "@A({ b, |c })", "@A({ |c, b })"],
      ["Perl", "sub f { a => 1, |b => 2 }", "sub f { |b => 2, a => 1 }"],
      ["Shell", "ls a{b,|c}", "ls a{|c,b}"],
      ["JavaScript", "for (let i = 0, j = 1; i < j; i++, |j--) {}", "for (let i = 0, j = 1; i < j; |j--, i++) {}"],
      ["C#", "for (int i = 0, j = 1; i < j; i++, |j--) {}", "for (int i = 0, j = 1; i < j; |j--, i++) {}"],
      ["C++", "void f() { std::string s(128, |'\\0'); }", "void f() { std::string s(|'\\0', 128); }"],
      ["C++", 'void f() { const A p{"a", |B::c}; }', 'void f() { const A p{|B::c, "a"}; }'],
      ["CSS", "a { transition: b 1s, |c 2s; font: d, e }", "a { transition: |c 2s, b 1s; font: d, e }"],
      ["CSS", "a { b: c; font: d,\n  |e !important }", "a { b: c; font: |e,\n  d !important }"],
      ["SCSS", "a { b { font: d, |e; } }", "a { b { font: |e, d; } }"],
      ["Less", "a { b { font: d, |e; } }", "a { b { font: |e, d; } }"],
      ["Julia", "[1, 2; 3, |4]", "[1, 2; |4, 3]"],
    ])("still moves the elements of a list in %s: %s", async (language, before, after) => {
      expect(await move(language, before, moveElementLeft)).toBe(after);
    });

    it.each([
      // A comprehension or a generator is one element.
      ["Python", "f([|a for a, b in c], d)", "f(d, [|a for a, b in c])"],
      ["Python", "f({k: |v for k, v in c.items()}, d)", "f(d, {k: |v for k, v in c.items()})"],
      ["Python", "f({a for a, b in |c}, d)", "f(d, {a for a, b in |c})"],
      ["Python", "f((a for a, b |in c), d)", "f(d, (a for a, b |in c))"],
      ["Python", "f(g(|a for a, b in c), d)", "f(d, g(|a for a, b in c))"],
      ["Python", "f([a async |for a, b in c], d)", "f(d, [a async |for a, b in c])"],
      ["Python", "f([a for |a in b for c, d in a], d)", "f(d, [a for |a in b for c, d in a])"],
      // Its targets are a list.
      ["Python", "[a for |a, b in c]", "[a for b, |a in c]"],
      ["Python", "f(a for a in b for |c, d in a)", "f(a for a in b for d, |c in a)"],
      ["Python", "{k: v for _, |k, v in c}", "{k: v for _, v, |k in c}"],
      ["Python", "[a for |a, (b, c) in d]", "[a for (b, c), |a in d]"],
      ["Python", "[a for (|a, b), c in d]", "[a for (b, |a), c in d]"],
      ["Python", "f([(|a, b) for a, b in c], d)", "f([(b, |a) for a, b in c], d)"],
      ["Python", "[a for a, b in f(|c, d)]", "[a for a, b in f(d, |c)]"],
      // The parameters of a lambda are a list, and the lambda is one element of the list around it.
      ["Python", "f(|c, key=lambda a, b: a)", "f(key=lambda a, b: a, |c)"],
      ["Python", "f(lambda a, b: a| + b, c)", "f(c, lambda a, b: a| + b)"],
      ["Python", "f(|lambda a, b: a, c)", "f(c, |lambda a, b: a)"],
      ["Python", "f(lambda |a, b: a, c)", "f(lambda b, |a: a, c)"],
      ["Python", "f(lambda |a: a, c)", "f(c, lambda |a: a)"],
      ["Python", "f(lambda a=(|1), b=2: a, c)", "f(lambda b=2, a=(|1): a, c)"],
      ["Python", "f(lambda |a=lambda x, y: x, b=2: a, c)", "f(lambda b=2, |a=lambda x, y: x: a, c)"],
      ["Python", "[lambda |a, b: a for c, d in e]", "[lambda b, |a: a for c, d in e]"],
      ["Rust", "fn f() { g(|0, ~a, b~ a + b); }", "fn f() { g(~a, b~ a + b, |0); }"],
      ["Rust", "fn f() { g(|~a, b~ a, 0); }", "fn f() { g(0, |~a, b~ a); }"],
      ["Rust", "fn f() { g(~|a: A<B, C>, b~ a, 0); }", "fn f() { g(~b, |a: A<B, C>~ a, 0); }"],
      ["Rust", "fn f() { g(move ~(|a, b), c~ a, 0); }", "fn f() { g(move ~(b, |a), c~ a, 0); }"],
      // Names that share a type.
      ["Go", "package p\nfunc f(a, b |int, c string) {}", "package p\nfunc f(c string, a, b |int) {}"],
      ["Go", "package p\nfunc f(|a, b int, c string) {}", "package p\nfunc f(b, |a int, c string) {}"],
      ["Go", "package p\nfunc f(\n|a, // c\nb int,\n) {}", "package p\nfunc f(\nb, // c\n|a int,\n) {}"],
      ["Go", "package p\nfunc f(|a, /* c */ b int, d T) {}", "package p\nfunc f(/* c */ b, |a int, d T) {}"],
      ["Go", "package p\nfunc f() (|n int, a, b string) {}", "package p\nfunc f() (a, b string, |n int) {}"],
      ["Go", "package p\nvar f = func(|c T, a, b int) {}", "package p\nvar f = func(a, b int, |c T) {}"],
      ["Go", "package p\nfunc f[|T comparable, K, V any]() {}", "package p\nfunc f[K, V any, |T comparable]() {}"],
      ["Go", "package p\nfunc f(|int, string) {}", "package p\nfunc f(string, |int) {}"],
    ])("keeps a list without brackets in one element in %s: %s", async (language, before, after) => {
      const pipes = (text: string) => text.replaceAll("~", "|");
      const [at, to] = [before.indexOf("|"), after.indexOf("|")];
      const view = new EditorView({
        state: parsedState({
          doc: pipes(before.replace("|", "")),
          selection: EditorSelection.cursor(at),
          extensions: await LanguageDescription.matchLanguageName(languages, language)!.load(),
        }),
      });
      moveElementRight(view);
      expect(view.state.doc.toString()).toBe(pipes(after.replace("|", "")));
      expect(view.state.selection.main.head).toBe(to);
      view.destroy();
    });

    it.each([
      ["Python", "[a for a, |b in c]"],
      ["Python", "{k: v| for k, v in c.items()}"],
      ["Python", "f(|a for a, b in c)"],
      ["Python", "f(lambda a, |b: a, c)"],
      ["Go", "package p\nfunc f(a, |b int, c string) {}"],
    ])("moves nothing out of a list without brackets in %s: %s", async (language, text) => {
      expect(await move(language, text, moveElementRight)).toBe(text);
    });

    it.each(["JavaScript", "C#"])("leaves the declaration of a for loop alone in %s", async (language) => {
      const text = "for (let i = 0, |j = 1; i < j; i++) {}";
      expect(await move(language, text, moveElementLeft)).toBe(text);
    });

    it.each([
      ["(select |a, b from t)", "(select b, |a from t)"],
      ["(SELECT |a, b FROM t)", "(SELECT b, |a FROM t)"],
      ["(select a, |b from t)", null],
      ["(select b from |t, u where c > 1)", "(select b from u, |t where c > 1)"],
      ["f(x, (select |a, b from t))", "f(x, (select b, |a from t))"],
      ["f((select |a from t), x)", "f(x, (select |a from t))"],
      ["f((sel|ect a, b from t), x)", "f(x, (sel|ect a, b from t))"],
      ["f((select a, b from t where |c = 1), x)", "f(x, (select a, b from t where |c = 1))"],
      ["(select a from t group by |a, b having c > 1)", "(select a from t group by b, |a having c > 1)"],
      ["(select a from t group by |a, b with rollup)", "(select a from t group by b, |a with rollup)"],
      ["(select a from t order by |a desc, b limit 1)", "(select a from t order by b, |a desc limit 1)"],
      ["(select a from t order by |a, b offset 5)", "(select a from t order by b, |a offset 5)"],
      ["(select a from t limit |5, 10)", null],
      ["(select a from t order by |a, b limit -1)", "(select a from t order by b, |a limit -1)"],
      ["(select a from t order by |a, b limit :n)", "(select a from t order by b, |a limit :n)"],
      ["(select a from |t, u union all select b from v)", "(select a from u, |t union all select b from v)"],
      ["(select a from |t, u for update)", "(select a from u, |t for update)"],
      ["(select |a, b, from t)", "(select b, |a, from t)"],
      ["f() over (partition by |a, b order by c)", "f() over (partition by b, |a order by c)"],
      ["f() over (partition by a, |b order by c, d)", null],
      [
        "f() over (order by |a, b rows between 1 preceding and 2 following)",
        "f() over (order by b, |a rows between 1 preceding and 2 following)",
      ],
      ["string_agg(|x, ',' order by y)", "string_agg(',', |x order by y)"],
      ["string_agg(x, ',' order by |y, z)", "string_agg(x, ',' order by z, |y)"],
      [
        "group_concat(distinct |a, b order by c separator ',')",
        "group_concat(distinct b, |a order by c separator ',')",
      ],
      ["(select distinct |a, b from t)", "(select distinct b, |a from t)"],
      ["(select distinct on (c) |a, b from t)", "(select distinct on (c) b, |a from t)"],
      ["(select top 5 |a, b from t)", "(select top 5 b, |a from t)"],
      ["(select /*+ FULL(t) */ |a, b from t)", "(select /*+ FULL(t) */ b, |a from t)"],
      ["(select |a, b -- last\n from t)", "(select b, |a -- last\n from t)"],
      ["(values |(1), (2) order by 1)", "(values (2), |(1) order by 1)"],
      [
        "(with |a as (select 1), b as (select 2) select * from a)",
        "(with b as (select 2), |a as (select 1) select * from a)",
      ],
      ["(update t set |a = 1, b = 2 where c = 3 returning a)", "(update t set b = 2, |a = 1 where c = 3 returning a)"],
      ["(delete from t returning |a, b)", "(delete from t returning b, |a)"],
      [
        "(insert into t values |(1), (2) on conflict do nothing)",
        "(insert into t values (2), |(1) on conflict do nothing)",
      ],
      [
        "(select |a, b from t union all select /*+ X */ c from u)",
        "(select b, |a from t union all select /*+ X */ c from u)",
      ],
      ["(select a from t, u for update of |t, u skip locked)", "(select a from t, u for update of u, |t skip locked)"],
      ["(select a from t for xml |path(''), type)", null],
      ["(select a from t for xml path(''), |type, root)", "(select a from t for xml path(''), root, |type)"],
      [
        "(insert into t with |a as (select 1), b as (select 2) select 3)",
        "(insert into t with b as (select 2), |a as (select 1) select 3)",
      ],
    ])("keeps the clauses of an SQL query in place: %s", async (before, after) => {
      expect(await move("SQL", before, moveElementRight)).toBe(after ?? before);
    });

    it.each([
      ["(select |a, limit, b from t)", "(select limit, |a, b from t)"],
      ["(select |a as offset, b from t)", "(select b, |a as offset from t)"],
      ["(select |a limit, b from t)", "(select b, |a limit from t)"],
      ["(select |t.from, b from t)", "(select b, |t.from from t)"],
      ["(select |a is distinct from b, c from t)", "(select c, |a is distinct from b from t)"],
      ["(select |* except (a, b), c from t)", "(select c, |* except (a, b) from t)"],
      ["(select |a::timestamp with time zone, b from t)", "(select b, |a::timestamp with time zone from t)"],
      ["(select a from |t join u on t.a = u.a, v)", "(select a from v, |t join u on t.a = u.a)"],
      ['(select |"from", b from t)', '(select b, |"from" from t)'],
      ["(select |a /* from */, b from t)", "(select b, |a /* from */ from t)"],
      ["(select a from t order by |offset, b)", "(select a from t order by b, |offset)"],
      ["greatest(|values(a), values(b))", "greatest(values(b), |values(a))"],
      ["insert into t (|offset, limit, values)", "insert into t (limit, |offset, values)"],
      ["create table t (|values text, range int not null)", "create table t (range int not null, |values text)"],
      [
        "create table t (|a int generated by default as identity, b int)",
        "create table t (b int, |a int generated by default as identity)",
      ],
      [
        "create table t (|a int references u on delete cascade, b int)",
        "create table t (b int, |a int references u on delete cascade)",
      ],
      ["generate_series(|:from, :to, 1)", "generate_series(:to, |:from, 1)"],
      ["(select |a, :limit + 1, b from t)", "(select :limit + 1, |a, b from t)"],
      ["(select |sql_id as x, b from t)", "(select b, |sql_id as x from t)"],
      ["(select a from |f() with ordinality as x, t)", "(select a from t, |f() with ordinality as x)"],
    ])("does not take a name or a part of an expression for an SQL clause: %s", async (before, after) => {
      expect(await move("SQL", before, moveElementRight)).toBe(after);
    });

    it("keeps the clauses of a query injected into Java in place", async () => {
      const text = (list: string) =>
        `import org.springframework.data.jpa.repository.Query;\ninterface R { @Query("select a from A a where a.b in (select ${list} from C c)") void f(); }`;
      expect(await move("Java", text("|c.d, c.e"), moveElementRight)).toBe(text("c.e, |c.d"));
    });
  });
});

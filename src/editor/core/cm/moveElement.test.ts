import { describe, expect, it } from "vitest";
import { EditorSelection, type Extension } from "@codemirror/state";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorView } from "@codemirror/view";
import { parsedState } from "@/test/parsedState";
import { findLanguageDescription, loadSupport } from "./languages";
import { moveElementLeft, moveElementRight } from "./moveElement";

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
  });
});

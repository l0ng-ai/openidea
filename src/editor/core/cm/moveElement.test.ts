import { describe, expect, it } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { LanguageDescription, ensureSyntaxTree } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorView } from "@codemirror/view";
import { moveElementLeft, moveElementRight } from "./moveElement";

/** `|` marks the caret; returns the text (with caret) after running `cmd`. */
function run(text: string, cmd: typeof moveElementLeft, extensions: Extension = []): string {
  const pos = text.indexOf("|");
  const view = new EditorView({
    state: EditorState.create({ doc: text.replace("|", ""), selection: EditorSelection.cursor(pos), extensions }),
  });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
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
      expect(await left("Python", "f(a, # don't, (stop\n  b, |c)")).toBe("f(a, |c, # don't, (stop\n  b)");
      expect(await left("Kotlin", "f(a, /* don't, stop */ b, |c)")).toBe("f(a, |c, /* don't, stop */ b)");
      expect(await left("Kotlin", "// f(a, |b)")).toBe("// f(|b, a)");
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
  });
});

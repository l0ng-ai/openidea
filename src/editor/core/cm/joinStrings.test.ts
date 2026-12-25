import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { completedSyntaxState } from "@/test/syntax";
import { joinLines } from "./editing";
import { findLanguageDescription, loadSupport } from "./languages";
import { documentLanguage } from "./renderedDocs";

const NAMES: Record<string, [string, string]> = {
  java: ["Java", "A.java"],
  typescript: ["TypeScript", "a.ts"],
  typescriptreact: ["TSX", "a.tsx"],
  python: ["Python", "a.py"],
  kotlin: ["Kotlin", "a.kt"],
  csharp: ["C#", "a.cs"],
  groovy: ["Groovy", "a.groovy"],
  go: ["Go", "a.go"],
  c: ["C", "a.c"],
  cpp: ["C++", "a.cpp"],
  ruby: ["Ruby", "a.rb"],
};
const supports = Object.fromEntries(
  await Promise.all(
    Object.entries(NAMES).map(async ([id, name]) => [id, (await loadSupport(findLanguageDescription(...name)!))!]),
  ),
);
// SQL in a template string loads lazily; load it first so the first parse mounts it.
await loadSupport(findLanguageDescription("SQL", "a.sql")!);

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** Join Lines on `text` with the caret at `¦` (else on the first line) or two `¦` around a selection; `¦` marks the caret after. */
function joined(language: string, text: string): string {
  const [before, selected, after] = text.split("¦");
  const anchor = selected === undefined ? 0 : before!.length;
  const state = EditorState.create({
    doc: text.replaceAll("¦", ""),
    selection: { anchor, head: after === undefined ? anchor : anchor + selected!.length },
    extensions: [supports[language]!, documentLanguage.of(language)],
  });
  const view = new EditorView({ state: completedSyntaxState(state) });
  views.push(view);
  joinLines(view);
  const { doc, selection } = view.state;
  if (!selection.main.empty) return doc.toString();
  return `${doc.sliceString(0, selection.main.head)}¦${doc.sliceString(selection.main.head)}`;
}

describe("Join Lines on a string split over two lines", () => {
  it.each([
    ["java", 'String s = "Hello, " +\n        "world";', 'String s = "Hello, ¦world";'],
    ["java", 'String s = "Hello, "\n        + "world";', 'String s = "Hello, ¦world";'],
    ["typescript", 'const s = "Hello, " +\n  "world";', 'const s = "Hello, ¦world";'],
    ["typescript", "f(a + 'b' + \n  'c', d)", "f(a + 'b¦c', d)"],
    ["typescriptreact", 'const s = <a href={"/a" +\n  "/b"} />;', 'const s = <a href={"/a¦/b"} />;'],
    ["python", "s = ('Hello, '\n     'world')", "s = ('Hello, ¦world')"],
    ["python", 's = ("Hello, " +\n     "world")', 's = ("Hello, ¦world")'],
    ["python", 's = (f"{a} "\n     f"{b}")', 's = (f"{a} ¦{b}")'],
    ["kotlin", 'val s = "Hello, " +\n    "world"', 'val s = "Hello, ¦world"'],
    ["csharp", 'var s = "Hello, " +\n    "world";', 'var s = "Hello, ¦world";'],
    ["csharp", 'var s = @"C:\\" +\n    @"dir";', 'var s = @"C:\\¦dir";'],
    ["groovy", "def s = 'Hello, ' +\n    'world'", "def s = 'Hello, ¦world'"],
    ["go", 'var s = "Hello, " +\n\t"world"', 'var s = "Hello, ¦world"'],
    ["c", 'puts("Hello, "\n     "world");', 'puts("Hello, ¦world");'],
    ["cpp", 'auto s = L"Hello, "\n  L"world";', 'auto s = L"Hello, ¦world";'],
    ["java", 'String s = "" +\n    "a";', 'String s = "¦a";'],
    ["java", 'String s = "a\\"" +\n    "\\"b";', 'String s = "a\\"¦\\"b";'],
    ["java", 'String s = "a" +\n    "b"; // "c"', 'String s = "a¦b"; // "c"'],
    ["java", 'f("a" +\n    "b" + c);', 'f("a¦b" + c);'],
    ["typescript", 'const f = () => "a" +\n  "b";', 'const f = () => "a¦b";'],
    ["kotlin", 'val s = if (c) "a" +\n  "b" else d', 'val s = if (c) "a¦b" else d'],
    ["java", 'f(n + /* x */ "a" +\n    "b" /* y */ + c);', 'f(n + /* x */ "a¦b" /* y */ + c);'],
    ["csharp", 'var s = "" + "a" +\n    "b" + c;', 'var s = "" + "a¦b" + c;'],
  ])("%s: %s", (language, text, expected) => {
    expect(joined(language, text)).toBe(expected);
  });

  it("merges a long selected chain without rescanning it from each line", () => {
    const text = `var s = ¦${Array(1500).fill('"a"').join(" +\n  ")}¦;`;
    const start = performance.now();
    expect(joined("csharp", text)).toBe(`var s = "${"a".repeat(1500)}";`);
    // About 0.2 s. With a scan of the chain for each line, 800 lines took 8 s.
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it("merges every literal of the selected lines", () => {
    expect(joined("java", 's = ¦"a" +\n  "b" +\n  "" +\n  "c" +\n  d¦;')).toBe('s = "ab" + "c" + d;');
    expect(joined("python", 's = (¦"a"\n  "b"\n  "c"¦)')).toBe('s = ("abc")');
  });
});

describe("Join Lines keeps two literals", () => {
  it.each([
    // The operator or call belongs to one of them.
    ["typescript", 'n = "a" +\n  "bc".length;', 'n = "a" +¦ "bc".length;'],
    ["typescript", 'n = "a" +\n  "bc"\n    .length;', 'n = "a" +¦ "bc"\n    .length;'],
    ["typescript", 'n = "a" +\n  "bc"[0];', 'n = "a" +¦ "bc"[0];'],
    ["typescript", 't = typeof "a" +\n  "b";', 't = typeof "a" +¦ "b";'],
    ["kotlin", 'val n = "a" +\n  "bc"?.length', 'val n = "a" +¦ "bc"?.length'],
    ["python", 's = (n * "a" +\n  "b")', 's = (n * "a" +¦ "b")'],
    ["python", 's = ("a" +\n  "%d" % n)', 's = ("a" +¦ "%d" % n)'],
    ["typescript", 'n = "a" +\n  "bc" // note\n    .length;', 'n = "a" +¦ "bc" // note\n    .length;'],
    ["typescript", 'n = "a" +\n  "bc" /* note */.length;', 'n = "a" +¦ "bc" /* note */.length;'],
    ["typescript", 'n = 2 * /* note */ "3" +\n  "4";', 'n = 2 * /* note */ "3" +¦ "4";'],
    ["typescript", 'n = +"1" +\n  "2";', 'n = +"1" +¦ "2";'],
    ["typescript", 'return +"1" +\n  "2";', 'return +"1" +¦ "2";'],
    ["python", 's = ("id: " +\n  "a"\n  "b".upper())', 's = ("id: " +¦ "a"\n  "b".upper())'],
    ["python", 's = (n * "x" "a" +\n  "b")', 's = (n * "x" "a" +¦ "b")'],
    ["kotlin", 'val l = listOf("x") + "a" +\n  "b"', 'val l = listOf("x") + "a" +¦ "b"'],
    ["groovy", "def l = list + 'x' + 'a' +\n  'b'", "def l = list + 'x' + 'a' +¦ 'b'"],
    ["typescript", "sql`SET n = '1' +\n  '2'`", "sql`SET n = '1' +¦ '2'`"],
    ["python", 's = ("a" +\n  "b" \\\n  .upper())', 's = ("a" +¦ "b" \\\n  .upper())'],
    ["csharp", 'x = "a" +\n  "b" switch { _ => 1 };', 'x = "a" +¦ "b" switch { _ => 1 };'],
    ["kotlin", 'val c = "a" +\n  "b"::class', 'val c = "a" +¦ "b"::class'],
    ["csharp", 'var s = (XName)"a" +\n  "b";', 'var s = (XName)"a" +¦ "b";'],
    ["java", 'Object o = (Object) "a" +\n  "b";', 'Object o = (Object) "a" +¦ "b";'],
    ["typescript", 'n = <any>"a" +\n  "b";', 'n = <any>"a" +¦ "b";'],
    // One literal would read differently.
    ["typescript", 's = "\\0" +\n  "1";', 's = "\\0" +¦ "1";'],
    ["c", 'puts("\\x41"\n  "B");', 'puts("\\x41"¦ "B");'],
    ["csharp", 's = "\\x4" +\n  "1";', 's = "\\x4" +¦ "1";'],
    ["kotlin", 'val s = "$a" +\n  "b"', 'val s = "$a" +¦ "b"'],
    ["kotlin", 'val s = "$" +\n  "{b}"', 'val s = "$" +¦ "{b}"'],
    // Not the same kind of literal.
    ["typescript", "s = 'a' +\n  \"b\";", "s = 'a' +¦ \"b\";"],
    ["python", 's = ("a{}"\n  f"{b}")', 's = ("a{}"¦ f"{b}")'],
    ["python", 's = (r"\\d"\n  "\\n")', 's = (r"\\d"¦ "\\n")'],
    ["c", 'x = R"(a)"\n  R"(b)";', 'x = R"(a)"¦ R"(b)";'],
    ["cpp", 'auto s = R"(a)"\n  R"(b)";', 'auto s = R"(a)"¦ R"(b)";'],
    ["java", "int n = 'a' +\n  'b';", "int n = 'a' +¦ 'b';"],
    ["csharp", "int n = 'a' +\n  'b';", "int n = 'a' +¦ 'b';"],
    ["kotlin", "val n = 'a' +\n  'b'", "val n = 'a' +¦ 'b'"],
    ["kotlin", 'val s = "a" +\n  """{"b": "c"\n}"""', 'val s = "a" +¦ """{"b": "c"\n}"""'],
    ["python", 's = ("""a""" +\n  """b""")', 's = ("""a""" +¦ """b""")'],
    // Not a concatenation, or not one of this language.
    ["typescript", 'f("a",\n  "b");', 'f("a",¦ "b");'],
    ["java", 's += "a"\n  + b + "c";', 's += "a"¦ + b + "c";'],
    ["java", '// "a" +\n// "b"', '// "a" +¦ "b"'],
    ["ruby", 's = "a" +\n  "b"', 's = "a" +¦ "b"'],
  ])("%s: %s", (language, text, expected) => {
    expect(joined(language, text)).toBe(expected);
  });

  it("sees an operator above a continued line", () => {
    expect(joined("python", 's = (n * \\\n  ¦"a" +\n  "b")')).toBe('s = (n * \\\n  "a" +¦ "b")');
  });

  it("reads a tagged template as SQL there", () => {
    const state = completedSyntaxState(
      EditorState.create({ doc: "sql`SET n = '1'`", extensions: supports.typescript! }),
    );
    expect(syntaxTree(state).topNode.name).toBe("Script");
    expect(syntaxTree(state).resolveInner(14, -1).name).toBe("String");
  });

  it("carries a comment between them, as before", () => {
    expect(joined("java", 's = "a" + // x\n  "b";')).toBe('s = "a" + /* x */¦ "b";');
  });
});

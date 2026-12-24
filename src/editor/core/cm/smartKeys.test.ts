import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import { indentService, indentUnit, LanguageSupport, StreamLanguage } from "@codemirror/language";
import { closeBrackets, insertBracket } from "@codemirror/autocomplete";
import { history, isolateHistory, undo } from "@codemirror/commands";
import { html } from "@codemirror/lang-html";
import { java } from "@codemirror/lang-java";
import { javascript } from "@codemirror/lang-javascript";
import { languages as cmLanguages } from "@codemirror/language-data";
import { kotlin, csharp } from "@codemirror/legacy-modes/mode/clike";
import { python } from "@codemirror/legacy-modes/mode/python";
import { groovy } from "@codemirror/legacy-modes/mode/groovy";
import { rust } from "@codemirror/legacy-modes/mode/rust";
import { go } from "@codemirror/legacy-modes/mode/go";
import { validateEditorExtras } from "@/platform/editorSettings";
import { useProject } from "@/platform/project";
import {
  autoIndentBackspace,
  cursorLineEnd,
  skipClosingBracket,
  enterInStringLiteral,
  insertTab,
  smartBackspace,
  smartBackspaceApplies,
  tabOut,
  tabOutOfScope,
} from "./smartKeys";
import { prefsExtension } from "./prefs";
import { findLanguageDescription, languageDescriptionFor, loadLanguageInfos, loadSupport } from "./languages";
import { javascriptWithTemplates } from "./templateLanguages";
import { stickySelectionField, toggleStickySelection } from "./stickySelection";
import { hungryBackspace } from "./lineDeletion";
import { baseExtensions, type SetupOptions } from "./setup";
import type { EditorSettings } from "@/platform/ipc";

const STARLARK = {
  id: "starlark",
  name: "Starlark",
  extensions: ["bzl"],
  uiMode: null,
  lineComment: "#",
  blockComment: null,
  indent: { tabSize: 4, insertSpaces: true },
  editing: {
    indentAfter: [":"],
    dedentAfter: ["return", "pass", "fail"],
    pairs: ['"""', "'''"],
    stringPrefixes: ["r", "b"],
    indentationBased: true,
  },
};
import { interpolationParser } from "./interpolation";

/** One unit (2) deeper after a (non-blank) line ending in `{`, one less on a line starting with `}`. */
const braces = indentService.of((cx, pos) => {
  let prev = cx.lineAt(pos, -1);
  do {
    if (prev.from === 0) return 0;
    prev = cx.lineAt(prev.from - 1, -1);
  } while (!prev.text.trim());
  const base = /^ */.exec(prev.text)![0].length;
  const own = cx.state.doc.lineAt(pos).text;
  return Math.max(0, base + (prev.text.trimEnd().endsWith("{") ? 2 : 0) - (/^\s*}/.test(own) ? 2 : 0));
});

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** `|` marks carets, `[`/`]` a selection. */
function make(text: string, extensions: Extension = [], unit = "  ") {
  const ranges: ReturnType<typeof EditorSelection.cursor>[] = [];
  let doc = "";
  let anchor = -1;
  for (const ch of text) {
    if (ch === "|") ranges.push(EditorSelection.cursor(doc.length));
    else if (ch === "[") anchor = doc.length;
    else if (ch === "]") ranges.push(EditorSelection.range(anchor, doc.length));
    else doc += ch;
  }
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.create(ranges.length ? ranges : [EditorSelection.cursor(0)]),
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        EditorState.tabSize.of(4),
        indentUnit.of(unit),
        extensions,
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function show(view: EditorView): string {
  const { doc, selection } = view.state;
  let out = doc.toString();
  for (const r of [...selection.ranges].sort((a, b) => b.from - a.from))
    out = r.empty
      ? out.slice(0, r.head) + "|" + out.slice(r.head)
      : out.slice(0, r.from) + "[" + out.slice(r.from, r.to) + "]" + out.slice(r.to);
  return out;
}

describe("End on a blank line", () => {
  const initial = useProject.getState().settings;
  const enable = (endOnBlankLine: boolean) =>
    useProject.setState({ settings: { ...initial, editor: { smartKeys: { endOnBlankLine } } } });
  beforeEach(() => enable(true));
  afterEach(() => useProject.setState({ settings: initial }));
  const end = (text: string, ext: Extension = java(), unit = "    ") => {
    const v = make(text, ext, unit);
    cursorLineEnd(v);
    return show(v);
  };

  it("moves the caret to the indent the language computes", () => {
    expect(end("class A {\n|\n}")).toBe("class A {\n    |\n}");
    expect(end("class A {\n  |\n}")).toBe("class A {\n    |\n}");
    expect(end("class A {\n    void f() {\n|\n    }\n}", java(), "\t")).toBe(
      "class A {\n    void f() {\n\t\t|\n    }\n}",
    );
  });

  it("moves to the end of a line that is not blank, already indented, or has no indent", () => {
    expect(end("class A {\n|    int a;\n}")).toBe("class A {\n    int a;|\n}");
    expect(end("class A {\n  |    \n}")).toBe("class A {\n      |\n}");
    expect(end("class A {\n}\n|\n")).toBe("class A {\n}\n|\n");
    expect(end("  text\n|\n", [])).toBe("  text\n|\n");
  });

  it("does not change a multi-line string", () => {
    const js = javascript();
    expect(end("function f() {\n  return `a\n|\nb`;\n}", js, "  ")).toBe("function f() {\n  return `a\n|\nb`;\n}");
    expect(end('class A {\n    String s = """\n|\n        """;\n}')).toBe(
      'class A {\n    String s = """\n|\n        """;\n}',
    );
  });

  it("does not change a PHP heredoc", async () => {
    const php = (await cmLanguages.find((l) => l.name === "PHP")!.load()) as LanguageSupport;
    const doc = "<?php\nfunction f() {\n    $a = <<<X\nfoo\n|\nX;\n}\n";
    expect(end(doc, php)).toBe(doc);
  });

  it("goes by the code above in Python, where only that line tells the indent", async () => {
    const py = (await cmLanguages.find((l) => l.name === "Python")!.load()) as LanguageSupport;
    expect(end("def f():\n|", py)).toBe("def f():\n    |");
    expect(end("def f():\n    x = 1\n\n|", py)).toBe("def f():\n    x = 1\n\n    |");
    expect(end("x = 1\n|\n", py)).toBe("x = 1\n|\n");
    const nested = (blank: string) =>
      `class A:\n    def f(self):\n        x = 1\n${blank}\n    def g(self):\n        pass`;
    expect(end(nested("|"), py)).toBe(nested("        |"));
    expect(end(nested("\n|"), py)).toBe(nested("\n    |"));
    const separated = "def f():\n    x = 1\n\n|\ndef g():\n    pass";
    expect(end(separated, py)).toBe(separated);
  });

  it("stays at the level of a Java annotation above", async () => {
    const support = await loadSupport((await languageDescriptionFor("A.java", undefined, null))!);
    expect(end("@Foo\n|\nclass A {\n}", support!)).toBe("@Foo\n|\nclass A {\n}");
    expect(end("class A {\n    @Foo\n|\n    int a;\n}", support!)).toBe("class A {\n    @Foo\n    |\n    int a;\n}");
  });

  it("only moves the caret in Vim's Normal and Visual modes", () => {
    const press = (mode: string, vim = true) => {
      const v = make("class A {\n|\n}", java(), "    ");
      v.dom.toggleAttribute("data-openidea-vim", vim);
      v.dom.setAttribute("data-vim-mode", mode);
      cursorLineEnd(v);
      return show(v);
    };
    expect(press("normal")).toBe("class A {\n|\n}");
    expect(press("visual")).toBe("class A {\n|\n}");
    expect(press("insert")).toBe("class A {\n    |\n}");
    // The mode stays on an editor whose Vim was turned off.
    expect(press("normal", false)).toBe("class A {\n    |\n}");
  });

  it("keeps the selection of sticky selection mode", () => {
    const v = make("class A {\n    |int a;\n\n}", [java(), stickySelectionField], "    ");
    toggleStickySelection(v);
    v.dispatch({ selection: EditorSelection.range(14, 21) });
    cursorLineEnd(v);
    expect(v.state.doc.toString()).toBe("class A {\n    int a;\n\n}");
    expect(v.state.selection.main).toMatchObject({ anchor: 14, head: 21 });
  });

  it("handles every caret, and undoes in one step", () => {
    const v = make("class A {\n|\n    i|nt a;\n|\n}", [java(), history()], "    ");
    cursorLineEnd(v);
    expect(show(v)).toBe("class A {\n    |\n    int a;|\n    |\n}");
    undo(v);
    expect(v.state.doc.toString()).toBe("class A {\n\n    int a;\n\n}");
  });

  it("leaves the text alone when off or read-only", () => {
    expect(end("class A {\n|\n}", [java(), EditorState.readOnly.of(true)])).toBe("class A {\n|\n}");
    enable(false);
    expect(end("class A {\n|\n}")).toBe("class A {\n|\n}");
  });

  it("is what the End key runs, while Shift+End only selects", () => {
    const press = (text: string, endOnBlankLine: boolean, shiftKey = false) => {
      enable(endOnBlankLine);
      const prefs = prefsExtension({
        prefs: validateEditorExtras({ smartKeys: { endOnBlankLine } }),
        path: "",
        showWhitespace: false,
        hardWrapAt: 120,
        readOnly: false,
        language: "java",
      });
      const v = make(text, [java(), prefs, keymap.of([{ key: "End", run: () => true }])], "    ");
      runScopeHandlers(v, new KeyboardEvent("keydown", { key: "End", keyCode: 35, shiftKey }), "editor");
      return show(v);
    };
    expect(press("class A {\n|\n}", true)).toBe("class A {\n    |\n}");
    expect(press("class A {\n|\n}", false)).toBe("class A {\n|\n}");
    expect(press("class A {\n|\n}", true, true)).toBe("class A {\n|\n}");
  });
});

describe("Enter in a string literal", () => {
  const enter = (text: string, language: string, ext: Extension) => {
    const v = make(text, ext, "    ");
    const handled = enterInStringLiteral(language)(v);
    return handled ? show(v) : null;
  };

  it("splits a Java string into two joined with +, keeping the value", () => {
    expect(enter('class A {\n    String t = "hello|world";\n}', "java", java())).toBe(
      'class A {\n    String t = "hello" +\n            "|world";\n}',
    );
  });

  it("uses the literal's own quote in JavaScript", () => {
    expect(enter("const t = 'ab|cd';", "javascript", javascript())).toBe("const t = 'ab' +\n    '|cd';");
  });

  it("does not split a JavaScript string where only a literal may stand", () => {
    for (const text of [
      'import x from "./a|b";',
      'import "./a|b";',
      'await import("./a|b");',
      'type M = typeof import("./a|b");',
      'import { "a|b" as x } from "m";',
      'export * from "./a|b";',
      'export { x } from "./a|b";',
      '"use |strict";',
      'let t: "a|b" | "c";',
      'type T = Pick<X, "a|b">;',
      'interface I { "a|b": string }',
      'const o = { "a|b": 1 };',
      'const { "a|b": c } = o;',
      'class A { "a|b" = 1 }',
      'declare module "a|b" {}',
    ])
      expect(enter(text, "typescript", javascript({ typescript: true })), text).toBeNull();
    const tsx = javascript({ typescript: true, jsx: true });
    expect(enter('const a = <a title="ab|cd" />;', "typescriptreact", tsx)).toBeNull();
    expect(enter('const a = <a title="ab|cd"', "typescriptreact", tsx)).toBeNull();
    expect(enter('const a = <a title="ab|cd" />;', "javascript", javascript({ jsx: true }))).toBeNull();
    expect(enter('const a = <a title={"ab|cd"} />;', "typescriptreact", tsx)).toBe(
      'const a = <a title={"ab" +\n    "|cd"} />;',
    );
  });

  it("still splits JavaScript strings that are values", () => {
    for (const text of [
      'f("a|b");',
      'const o = { "k": "a|b" };',
      'const { a = "a|b" } = o;',
      'enum E { A = "a|b" }',
      'for (const c of "a|b") {}',
      'x = y + "a|b";',
      'x = y === "a|b" ? 1 : 2;',
      'export default "a|b";',
      'export = "a|b";',
      'export default /* c */ "a|b";',
      'const o = { k: /* c */ "a|b" };',
      'class A { x = /* c */ "a|b" }',
      'const x = a "a|b";',
      'foo(a "a|b");',
    ])
      expect(enter(text, "typescript", javascript({ typescript: true })), text).toBe(
        text.replace("a|b", 'a" +\n    "|b'),
      );
  });

  it("does not split a quoted value of the HTML in a template literal", () => {
    const js = javascriptWithTemplates({ typescript: true }, () => html().language);
    expect(enter('const t = html`<script>const a = "ab|cd";</script>`;', "typescript", js)).toBe(
      'const t = html`<script>const a = "ab" +\n    "|cd";</script>`;',
    );
    expect(enter('const t = html`<a title="ab|cd"></a>`;', "typescript", js)).toBeNull();
    expect(enter('const t = html`<a title=${"ab|cd"}></a>`;', "typescript", js)).toBe(
      'const t = html`<a title=${"ab" +\n    "|cd"}></a>`;',
    );
  });

  it("does not take the text between two interpolations for a string", () => {
    const ts = javascript({ typescript: true });
    expect(enter('t = String.raw`<a href="${url}" ti|tle="${title}">`;', "typescript", ts)).toBeNull();
    const kt = StreamLanguage.define(interpolationParser(kotlin, "Kotlin"));
    expect(enter('val t = """<a href="$u">x|</a>""".trimIndent()', "kotlin", kt)).toBeNull();
    expect(enter('val t = """<a href="${u}" ti|tle="${v}">"""', "kotlin", kt)).toBeNull();
  });

  it("splits computed names and strings right after = in a JSX file", () => {
    const v = make('const o = { "abcd": 1 };', javascript({ typescript: true }), "    ");
    v.dispatch({
      changes: [
        { from: 12, insert: "[" },
        { from: 18, insert: "]" },
      ],
      selection: { anchor: 16 },
    });
    enterInStringLiteral("typescript")(v);
    expect(show(v)).toBe('const o = { ["ab" +\n    "|cd"]: 1 };');
    const tsx = javascript({ typescript: true, jsx: true });
    expect(enter('el.title="ab|cd";', "typescriptreact", tsx)).toBe('el.title="ab" +\n    "|cd";');
    expect(enter('const a = <Foo<T> title="ab|cd"', "typescriptreact", tsx)).toBeNull();
    expect(enter('const x="ab|cd";', "typescriptreact", tsx)).toBe('const x="ab" +\n    "|cd";');
    expect(enter('function f(x="ab|cd") {}', "typescriptreact", tsx)).toBe('function f(x="ab" +\n    "|cd") {}');
  });

  it("puts the split string in parentheses where the code around it binds tighter than +", () => {
    const ts = javascript({ typescript: true });
    expect(enter('x = "ab|cd".length;', "typescript", ts)).toBe('x = ("ab" +\n    "|cd").length;');
    expect(enter('x = y + "ab|cd"\n  .trim();', "typescript", ts)).toBe('x = y + ("ab" +\n    "|cd")\n  .trim();');
    expect(enter('x = typeof "ab|cd";', "typescript", ts)).toBe('x = typeof ("ab" +\n    "|cd");');
    expect(enter('x = "1|2" * 2;', "typescript", ts)).toBe('x = ("1" +\n    "|2") * 2;');
    expect(enter('x = ("ab|cd").length;', "typescript", ts)).toBe('x = ("ab" +\n    "|cd").length;');
    // `(` after a line without `;` would call it.
    expect(enter('foo();\n"ab|cd".trim()', "typescript", ts)).toBe('foo();\n("ab" +\n    "|cd").trim()');
    expect(enter('foo();\n// note\n"ab|cd".trim()', "typescript", ts)).toBe(
      'foo();\n// note\n("ab" +\n    "|cd").trim()',
    );
    expect(enter('function f() {}\n"ab|cd".trim()', "typescript", ts)).toBe(
      'function f() {}\n("ab" +\n    "|cd").trim()',
    );
    expect(enter('if (a) "ab|cd".trim()', "typescript", ts)).toBe('if (a) ("ab" +\n    "|cd").trim()');
    expect(enter('foo()\n"ab|cd".trim()', "typescript", ts)).toBeNull();
    expect(enter('int n = "ab|cd".length();', "java", java())).toBe('int n = ("ab" +\n        "|cd").length();');
    expect(enter('f("ab|cd", x.y);', "java", java())).toBe('f("ab" +\n        "|cd", x.y);');
    // `make` reads brackets as a selection.
    const cs = make('var c = "abcd"', StreamLanguage.define(csharp), "    ");
    cs.dispatch({ changes: { from: 14, insert: "[1];" }, selection: { anchor: 11 } });
    enterInStringLiteral("csharp")(cs);
    expect(show(cs)).toBe('var c = ("ab" +\n        "|cd")[1];');
    const kt = StreamLanguage.define(kotlin);
    expect(enter('val r = "a|b".."c"', "kotlin", kt)).toBe('val r = "a" +\n        "|b".."c"');
    expect(enter('val n = "ab|cd"?.length', "kotlin", kt)).toBe('val n = ("ab" +\n        "|cd")?.length');
  });

  it("splits Groovy strings, but not the name of a Spock method", () => {
    const gr = StreamLanguage.define(groovy);
    expect(enter('def "adds| numbers"() {', "groovy", gr)).toBeNull();
    expect(enter('def s = "ab|cd"', "groovy", gr)).toBe('def s = "ab" +\n        "|cd"');
    expect(enter('s = "-|=" * 20', "groovy", gr)).toBe('s = ("-" +\n        "|=") * 20');
    // println would take the parentheses as its whole argument list.
    expect(enter('println "-|=" * 20', "groovy", gr)).toBeNull();
    expect(enter('return "-|=" * 20', "groovy", gr)).toBe('return ("-" +\n        "|=") * 20');
  });

  it("does not split a triple-quoted Groovy string, on one line or on many", () => {
    const gr = StreamLanguage.define(interpolationParser(groovy, "Groovy"));
    for (const text of [
      "def s = '''a|b'''",
      "def s = '''a|b'''.trim()",
      "def s = '''it's |on'''",
      "def s = '''|'''",
      "def s = ''|'a'''",
      "sh '''\n  'foo |bar'\n'''",
      "sh '''\n  x\n'foo |bar''''",
      'sh """\n  "foo |bar"\n"""',
    ])
      expect(enter(text, "groovy", gr), text).toBeNull();
    expect(enter("f('''a''', 'c|d')", "groovy", gr)).toBe("f('''a''', 'c' +\n        '|d')");
    expect(enter("def s = '''\n'''\nx = 'a|b'", "groovy", gr)).toBe("def s = '''\n'''\nx = 'a' +\n        '|b'");
  });

  it("leaves text blocks, escapes, other languages and positions outside the literal alone", () => {
    expect(enter('String t = """\n  a|b\n  """;', "java", java())).toBeNull();
    expect(enter('String t = "a\\|nb";', "java", java())).toBeNull();
    expect(enter('String t = |"ab";', "java", java())).toBeNull();
    expect(enter('t = "a|b"', "python", [])).toBeNull();
    expect(enter("char c = 'a|';", "java", java())).toBeNull();
  });

  it("splits a string of a language without a Lezer string node, and not a multi-line one", () => {
    const kt = StreamLanguage.define(interpolationParser(kotlin, "Kotlin"));
    expect(enter('fun f() {\n    val t = "hello|world"\n}', "kotlin", kt)).toBe(
      'fun f() {\n    val t = "hello" +\n            "|world"\n}',
    );
    expect(enter('val t = """\n  a|b\n  """', "kotlin", kt)).toBeNull();
    // Nor a piece of a raw string between substitutions.
    expect(enter('val t = """$x"hi|""""', "kotlin", kt)).toBeNull();
    expect(enter('val t = """{"id":"$id",|"name":"$name"}"""', "kotlin", kt)).toBeNull();
    const gr = StreamLanguage.define(interpolationParser(groovy, "Groovy"));
    expect(enter('def t = """{"id":"$id",|"name":"$name"}"""', "groovy", gr)).toBeNull();
    // A `$$` prefix is repeated: `$id` stays text in the second half.
    expect(enter('val t = $$"cost |$id"', "kotlin", kt)).toBe('val t = $$"cost " +\n        $$"|$id"');
    expect(enter('val t = $$"ab|cd".length', "kotlin", kt)).toBe('val t = ($$"ab" +\n        $$"|cd").length');
  });

  it("breaks a Rust or Go string without copying the line's indentation into the value (#9214)", () => {
    const rs = StreamLanguage.define(rust);
    expect(enter('fn main() {\n    let s = "|";\n}', "rust", rs)).toBe('fn main() {\n    let s = "\n|";\n}');
    expect(enter('fn main() {\n    let s = "ab|cd";\n}', "rust", rs)).toBe('fn main() {\n    let s = "ab\n|cd";\n}');
    // After a line continuation the next line's leading whitespace is dropped: indenting is fine.
    expect(enter('    let s = "ab\\|";', "rust", rs)).toBeNull();
    expect(enter("    s := `ab|cd`", "go", StreamLanguage.define(go))).toBe("    s := `ab\n|cd`");
  });

  it("breaks F# interpolated and verbatim strings without copying the indentation", async () => {
    const fs = (await loadSupport(findLanguageDescription("F#", "/p/a.fs")!))!;
    for (const open of ['"', '$"', '@"', '$@"', '@$"']) {
      expect(enter(`    let a = ${open}b|c"`, "fsharp", fs)).toBe(`    let a = ${open}b\n|c"`);
    }
    expect(enter('    let a = $"b\\|c"', "fsharp", fs)).toBeNull();
    expect(enter('    let a = $"""b|c"""', "fsharp", fs)).toBeNull();
  });

  it("breaks a Rust string right before an escape, but not inside it", async () => {
    const rs = (await cmLanguages.find((l) => l.name === "Rust")!.load()) as LanguageSupport;
    expect(enter('    let s = "ab|\\ncd";', "rust", rs)).toBe('    let s = "ab\n|\\ncd";');
    expect(enter('    let s = "ab\\|ncd";', "rust", rs)).toBeNull();
  });

  it("indents as usual in triple-quoted strings and outside string literals", () => {
    const py = StreamLanguage.define(python);
    expect(enter('def f():\n    """Doc|"""', "python", py)).toBeNull();
    expect(enter("fn main() {|}", "rust", StreamLanguage.define(rust))).toBeNull();
    expect(enter('let s = |"ab";', "rust", StreamLanguage.define(rust))).toBeNull();
  });

  describe("C#", () => {
    const cs = StreamLanguage.define(interpolationParser(csharp, "C#"));
    const press = (text: string) => enter(text, "csharp", cs);

    it("splits an interpolated string into two interpolated strings", () => {
      expect(press('    var s = $"ab|cd";')).toBe('    var s = $"ab" +\n            $"|cd";');
      expect(press('    var s = $"ab{x}|cd";')).toBe('    var s = $"ab{x}" +\n            $"|cd";');
      expect(press('    var s = $"ab|{x:N2}";')).toBe('    var s = $"ab" +\n            $"|{x:N2}";');
      expect(press('var s = $"{F("k")} a|b";')).toBe('var s = $"{F("k")} a" +\n        $"|b";');
      expect(press('F($"a", $"b|c");')).toBe('F($"a", $"b" +\n        $"|c");');
    });

    it("puts the parts in parentheses before a member access", () => {
      expect(press('var n = $"ab{x}|cd".Length;')).toBe('var n = ($"ab{x}" +\n        $"|cd").Length;');
      expect(press('var n = $"a|b" /* c */ .Length;')).toBe('var n = ($"a" +\n        $"|b") /* c */ .Length;');
      expect(press('var n = $"a|b" switch { _ => 1 };')).toBe('var n = ($"a" +\n        $"|b") switch { _ => 1 };');
    });

    it("puts the parts in parentheses after a cast", () => {
      expect(press('var k = (Key)$"a{x}|b";')).toBe('var k = (Key)($"a{x}" +\n        $"|b");');
    });

    it("does not read a comment after the string as code", () => {
      expect(press('F($"a|b" // done! see A.B\n);')).toBe('F($"a" +\n        $"|b" // done! see A.B\n);');
      expect(press('F($"a|b" /* c */ + d /* e */ .G);')).toBe('F($"a" +\n        $"|b" /* c */ + d /* e */ .G);');
      const divider = "/".repeat(80);
      expect(press(`F($"a|b" ${divider}\n);`)).toBe(`F($"a" +\n        $"|b" ${divider}\n);`);
    });

    it("reads a hole that spans lines, and ends an unfinished one with its line", () => {
      expect(press('var s = $"{F(\n  x)} a|b";')).toBe('var s = $"{F(\n  x)} a" +\n          $"|b";');
      expect(press('var s = $"{x";\nvar t = $"a|b";')).toBe('var s = $"{x";\nvar t = $"a" +\n        $"|b";');
    });

    it("reads holes with braces, strings and character literals of their own", () => {
      expect(press('var s = $"{x switch { 1 => "a", _ => "b" }} c|d";')).toBe(
        'var s = $"{x switch { 1 => "a", _ => "b" }} c" +\n        $"|d";',
      );
      expect(press('var s = $"{t.Trim(\'"\')} a|b";')).toBe('var s = $"{t.Trim(\'"\')} a" +\n        $"|b";');
      expect(press("var s = $\"{d:h'h'} a|b\";")).toBe('var s = $"{d:h\'h\'} a" +\n        $"|b";');
    });

    it("splits the inner string when the caret is in a hole's own string", () => {
      expect(press('var s = $"ab{F($"c|d")}";')).toBe('var s = $"ab{F($"c" +\n        $"|d")}";');
    });

    it("does not take a $ before the closing quote for a new string", () => {
      expect(press('Log($"{price}$",| "b");')).toBeNull();
      expect(press('var s = $"""{x}$"a|b" """;')).toBeNull();
      expect(press('var s = $"""\n$"a|b"\n""";')).toBeNull();
    });

    it("does not split a hole, an escape or a doubled brace", () => {
      expect(press('var s = $"ab{x|y}cd";')).toBeNull();
      expect(press('var s = $"ab\\|ncd";')).toBeNull();
      expect(press('var s = $"ab\\u00|e9";')).toBeNull();
      expect(press('var s = $"a\\U0001|F600b";')).toBeNull();
      expect(press('var s = $"ab{|{cd";')).toBeNull();
      expect(press('var s = $"ab}|}cd";')).toBeNull();
    });

    it("leaves raw strings, comments and positions outside the literal alone", () => {
      expect(press('var s = $"""ab|cd""";')).toBeNull();
      expect(press('// $"ab|cd"')).toBeNull();
      expect(press('var s = $|"ab";')).toBeNull();
      expect(press('var s = $"ab"|;')).toBeNull();
      expect(press('var s = @|"ab";')).toBeNull();
      expect(press('var s = $@|"ab";')).toBeNull();
    });

    it("breaks a verbatim string without copying the line's indentation into the value", () => {
      expect(press('    var s = @"ab|cd";')).toBe('    var s = @"ab\n|cd";');
      expect(press('    var s = $@"ab|cd{x}";')).toBe('    var s = $@"ab\n|cd{x}";');
      expect(press('    var s = $@"ab{x}c|d";')).toBe('    var s = $@"ab{x}c\n|d";');
      expect(press('var s = @"a\n    b|c";')).toBe('var s = @"a\n    b\n|c";');
      expect(press('    var s = @"a"|"b";')).toBeNull();
      expect(press('    var s = @$"ab|cd";')).toBe('    var s = @$"ab\n|cd";');
      expect(press('    var s = @"C:\\|cd";')).toBe('    var s = @"C:\\\n|cd";');
    });

    it("still splits a plain string", () => {
      expect(press('var s = "ab|cd";')).toBe('var s = "ab" +\n        "|cd";');
    });
  });

  it("splits after an escaped backslash", () => {
    expect(enter('String t = "a\\\\|b";', "java", java())).toBe('String t = "a\\\\" +\n        "|b";');
  });
});

describe("tab", () => {
  it("inserts whitespace up to the next indent stop at each caret", () => {
    const v = make("ab|c\n|x");
    insertTab(v);
    expect(show(v)).toBe("ab  |c\n  |x");
  });

  it("counts wide characters as two columns towards the indent stop", () => {
    const v = make("a张|x\n张|y");
    insertTab(v);
    expect(show(v)).toBe("a张 |x\n张  |y");
  });

  it("inserts a tab character when the code style uses tabs", () => {
    const v = make("a|b", [], "\t");
    insertTab(v);
    expect(show(v)).toBe("a\t|b");
  });

  it("indents the lines of a selection", () => {
    const v = make("[a\nb]");
    insertTab(v);
    expect(v.state.doc.toString()).toBe("  a\n  b");
  });

  it("replaces a whitespace-only selection like a caret", () => {
    const v = make("a[  ]b");
    insertTab(v);
    expect(show(v)).toBe("a |b");
  });
});

describe("smart backspace", () => {
  it("applies in 'proper indent' mode except in indentation-based languages", () => {
    expect(smartBackspaceApplies("autoindent", "java")).toBe(true);
    expect(smartBackspaceApplies("autoindent", "python")).toBe(false);
    expect(smartBackspaceApplies("autoindent", "gdscript")).toBe(false);
    expect(smartBackspaceApplies("nearest", "java")).toBe(false);
  });

  it("goes back to the proper indent from deeper whitespace", () => {
    const v = make("f {\n        |x\n}", braces);
    smartBackspace(v);
    expect(show(v)).toBe("f {\n  |x\n}");
  });

  it("joins with the line above at the proper indent", () => {
    const v = make("f {\n  a\n  |b\n}", braces);
    smartBackspace(v);
    expect(show(v)).toBe("f {\n  a |b\n}");
  });

  it("moves text up over a blank line at its proper indent", () => {
    const v = make("f {\n  a\n\n  |b\n}", braces);
    smartBackspace(v);
    expect(show(v)).toBe("f {\n  a\n  |b\n}");
  });

  it("joins an empty line without leaving a space", () => {
    const v = make("f {\n  a\n  |\n}", braces);
    smartBackspace(v);
    expect(show(v)).toBe("f {\n  a|\n}");
  });

  it("leaves Backspace after text to the default", () => {
    const v = make("f {\n  a|b\n}", braces);
    expect(autoIndentBackspace(v.state, v.state.selection.main.head)).toBeNull();
    expect(smartBackspace(v)).toBe(false);
  });
});

describe("tab out of pairs", () => {
  const ext = [closeBrackets(), tabOut];
  const type = (v: EditorView, ch: string) => {
    const tr = insertBracket(v.state, ch);
    if (tr) v.dispatch(tr);
    else v.dispatch(v.state.update(v.state.replaceSelection(ch), { userEvent: "input.type" }));
  };

  it("steps over a closing bracket the editor inserted", () => {
    const v = make("f|", ext);
    type(v, "(");
    type(v, "x");
    expect(show(v)).toBe("f(x|)");
    expect(insertTab(v)).toBe(true);
    expect(show(v)).toBe("f(x)|");
    // Once out, Tab inserts whitespace again.
    insertTab(v);
    expect(show(v)).toBe("f(x)  |");
  });

  it("ignores closers the user typed", () => {
    const v = make("f(x|)", ext);
    expect(tabOutOfScope(v)).toBe(false);
  });

  it("keeps the pair through edits elsewhere while the caret is inside, else forgets it", () => {
    const v = make("a f|", ext);
    type(v, "(");
    v.dispatch({ changes: { from: 0, to: 1, insert: "bb" } });
    expect(show(v)).toBe("bb f(|)");
    v.dispatch({ selection: { anchor: 0 } });
    v.dispatch({ changes: { from: 0, insert: "c" }, selection: { anchor: 6 } });
    expect(tabOutOfScope(v)).toBe(false);
  });
});

describe("quote pairs per language", () => {
  const typed = (language: string, support: Extension, text: string, chars: string) => {
    const v = make(text, [
      support,
      closeBrackets(),
      prefsExtension({
        prefs: validateEditorExtras({}),
        path: "",
        showWhitespace: false,
        hardWrapAt: 120,
        readOnly: false,
        language,
      }),
    ]);
    for (const ch of chars) {
      const tr = insertBracket(v.state, ch);
      if (tr) v.dispatch(tr);
      else v.dispatch(v.state.update(v.state.replaceSelection(ch), { userEvent: "input.type" }));
    }
    return show(v);
  };

  it("pairs template literal backticks in TypeScript", () => {
    expect(typed("typescript", javascript({ typescript: true }), "const g = |", "`")).toBe("const g = `|`");
  });

  it("pairs Python's prefixed and triple-quoted strings", () => {
    const py = StreamLanguage.define(python);
    expect(typed("python", py, "label = f|", '"')).toBe('label = f"|"');
    expect(typed("python", py, "p = rb|", "'")).toBe("p = rb'|'");
    expect(typed("python", py, "    |", '"""')).toBe('    """|"""');
  });

  it("pairs a definition's [editing] quotes and prefixes in a language without a mode", async () => {
    await loadLanguageInfos({ languages: async () => [STARLARK] } as never);
    // Typed through the input handlers, as a keyboard does.
    const keyed = (text: string, chars: string) => {
      const v = make(text, [
        closeBrackets(),
        prefsExtension({
          prefs: validateEditorExtras({}),
          path: "",
          showWhitespace: false,
          hardWrapAt: 120,
          readOnly: false,
          language: "starlark",
        }),
      ]);
      for (const ch of chars) {
        const r = v.state.selection.main;
        const insert = () => v.state.update(v.state.replaceSelection(ch), { userEvent: "input.type" });
        if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, r.from, r.to, ch, insert))) v.dispatch(insert());
      }
      return show(v);
    };
    expect(keyed("    |", '"""')).toBe('    """|"""');
    expect(keyed("x = |", "'''")).toBe("x = '''|'''");
    expect(keyed("p = r|", '"')).toBe('p = r"|"');
    expect(smartBackspaceApplies("autoindent", "starlark")).toBe(false);
  });

  it("keeps plain quotes for other languages and respects the options", () => {
    expect(typed("java", java(), "String s = |", '"')).toBe('String s = "|"');
    expect(typed("java", java(), "String s = |", "`")).toBe("String s = `|");
  });
});

describe("typing over a closing bracket", () => {
  const typed = (support: Extension, text: string, ch: string) => {
    const v = make(text, [support, skipClosingBracket]);
    const r = v.state.selection.main;
    const insert = () => v.state.update(v.state.replaceSelection(ch), { userEvent: "input.type" });
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, r.from, r.to, ch, insert))) v.dispatch(insert());
    return show(v);
  };
  const py = StreamLanguage.define(python);

  it("steps over a bracket that already closes a pair, typed or not", () => {
    expect(typed(java(), "int v = (1 + 2|);", ")")).toBe("int v = (1 + 2)|;");
    expect(typed(java(), "var a = new int() {1, 2|};", "}")).toBe("var a = new int() {1, 2}|;");
    expect(typed(py, "value = f(1, 2|)", ")")).toBe("value = f(1, 2)|");
    expect(typed(java(), "foo(\n  a\n|);", ")")).toBe("foo(\n  a\n)|;");
  });

  it("inserts the bracket where the line still lacks one", () => {
    expect(typed(java(), "f(g(x|);", ")")).toBe("f(g(x)|);");
    expect(typed(java(), "x = |)", ")")).toBe("x = )|)");
  });
});

describe("Rust lifetimes", () => {
  const typed = (text: string, chars: string) => {
    const v = make(text, [
      closeBrackets(),
      prefsExtension({
        prefs: validateEditorExtras({}),
        path: "",
        showWhitespace: false,
        hardWrapAt: 120,
        readOnly: false,
        language: "rust",
      }),
    ]);
    for (const ch of chars) {
      const r = v.state.selection.main;
      const insert = () => v.state.update(v.state.replaceSelection(ch), { userEvent: "input.type" });
      if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, r.from, r.to, ch, insert))) {
        const tr = insertBracket(v.state, ch);
        v.dispatch(tr ?? insert());
      }
    }
    return show(v);
  };

  it("keeps a lifetime's apostrophe single", () => {
    expect(typed("fn borrow<|>() {}", "'a")).toBe("fn borrow<'a|>() {}");
    expect(typed("fn f(x: &|str) {}", "'a ")).toBe("fn f(x: &'a |str) {}");
    expect(typed("struct S<'a, |> {}", "'b")).toBe("struct S<'a, 'b|> {}");
    expect(typed("fn f<T: |>() {}", "'static")).toBe("fn f<T: 'static|>() {}");
  });

  it("still pairs a char literal", () => {
    expect(typed("let c = |;", "'")).toBe("let c = '|';");
    expect(typed("f('a', |)", "'")).toBe("f('a', '|')");
  });
});

describe("changing quotes by typing over them", () => {
  const TS = javascript({ typescript: true, jsx: true });

  /** Types `ch` over the selections marked `[…]` in `text`; the result marks selections the same way, carets as `|`. */
  const over = (
    text: string,
    ch: string,
    { language = "typescriptreact", support = TS as Extension, smartKeys = {} as Record<string, unknown> } = {},
  ) => {
    const ranges: { anchor: number; head: number }[] = [];
    let doc = "";
    let start = 0;
    for (const c of text) {
      if (c === "[") start = doc.length;
      else if (c === "]") ranges.push({ anchor: start, head: doc.length });
      else doc += c;
    }
    const v = make(doc, [
      support,
      EditorState.allowMultipleSelections.of(true),
      closeBrackets(),
      prefsExtension({
        prefs: validateEditorExtras({ smartKeys }),
        path: "",
        showWhitespace: false,
        hardWrapAt: 120,
        readOnly: false,
        language,
      }),
    ]);
    v.dispatch({ selection: EditorSelection.create(ranges.map((r) => EditorSelection.range(r.anchor, r.head))) });
    const { from, to } = v.state.selection.main;
    const insert = () => v.state.update(v.state.replaceSelection(ch), { userEvent: "input.type" });
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, from, to, ch, insert))) v.dispatch(insert());
    let out = v.state.doc.toString();
    for (const r of [...v.state.selection.ranges].reverse())
      out = r.empty
        ? `${out.slice(0, r.head)}|${out.slice(r.head)}`
        : `${out.slice(0, r.from)}[${out.slice(r.from, r.to)}]${out.slice(r.to)}`;
    return out;
  };

  it("changes both quotes when one of them is selected", () => {
    expect(over("x = [']test';", "`")).toBe("x = `|test`;");
    expect(over("x = 'test['];", "`")).toBe("x = `test`|;");
    expect(over("x = [`]a ${b} c`;", '"')).toBe('x = "|a ${b} c";');
    expect(over("x = ['][']", '"')).toBe('x = "|"|');
    expect(over("f([']a', 'b')", '"')).toBe("f(\"|a\", 'b')");
  });

  it("changes the quotes of a selected string and keeps its text selected", () => {
    expect(over("x = ['test'];", '"')).toBe('x = "[test]";');
    expect(over("x = ['test'];", "'")).toBe("x = '[test]';");
    expect(over("// ['test'] it", "`")).toBe("// `[test]` it");
  });

  it("escapes and unescapes the quotes inside a string", () => {
    expect(over(`x = [']say "hi"';`, '"')).toBe(String.raw`x = "|say \"hi\"";`);
    expect(over(String.raw`x = 'it\'s['];`, '"')).toBe(`x = "it's"|;`);
    expect(over(`x = ['"a"'];`, '"')).toBe(String.raw`x = "[\"a\"]";`);
  });

  it("still wraps a selection that is not one quoted text", () => {
    expect(over("x = ['a' + 'b'];", "`")).toBe("x = `['a' + 'b']`;");
    expect(over("x = [test];", "'")).toBe("x = '[test]';");
    expect(over("// don[']t", '"')).toBe('// don"[\']"t');
    expect(over('x = [`]a ${b.c} "`;', '"')).toBe('x = "[`]"a ${b.c} "`;');
  });

  it("changes attribute quotes, but not around a quote it cannot escape", () => {
    expect(over("x = <a b=[']c' />;", '"')).toBe('x = <a b="|c" />;');
    expect(over(`x = <a b=[']c "d"' />;`, '"')).toBe(`x = <a b="[']"c "d"' />;`);
  });

  it("changes every selected string, once when both its quotes are selected", () => {
    expect(over("f([']a', [']b')", '"')).toBe('f("|a", "|b")');
    expect(over("f([']a['])", '"')).toBe('f("|a"|)');
  });

  it("works in modes without a Lezer grammar, and with a string prefix", () => {
    const opts = { language: "python", support: StreamLanguage.define(python) };
    expect(over("x = [']test'", '"', opts)).toBe('x = "|test"');
    expect(over("x = b[']test'", '"', opts)).toBe('x = b"|test"');
  });

  it("follows the Insert pair quote and Surround selection options", () => {
    expect(over("x = [']a';", '"', { smartKeys: { pairQuotes: false, surroundSelection: false } })).toBe(`x = "|a';`);
    expect(over("x = [']a';", '"', { smartKeys: { surroundSelection: false } })).toBe('x = "|a";');
    expect(over("x = ['a'];", '"', { smartKeys: { surroundSelection: false } })).toBe('x = "|;');
  });
});

describe("smart angle brackets", () => {
  /** The real wiring: prefsExtension attaches the `<` handler for the document's language. */
  const prefs = (language: string | undefined, smartKeys: Record<string, unknown> = {}) =>
    [
      closeBrackets(),
      prefsExtension({
        prefs: validateEditorExtras({ smartKeys }),
        path: "",
        showWhitespace: false,
        hardWrapAt: 120,
        readOnly: false,
        language,
      }),
    ] satisfies Extension[];

  /** Type through the real input handlers, falling back to a plain insert. */
  const type = (v: EditorView, ch: string) => {
    const r = v.state.selection.main;
    const insert = () => v.state.update(v.state.replaceSelection(ch), { userEvent: "input.type" });
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, r.from, r.to, ch, insert)))
      v.dispatch(v.state.replaceSelection(ch), { userEvent: "input.type" });
  };

  /** Types `<` at the caret (marked `|`) in `language` (whose parser is attached) and checks the doc. */
  const pair = (language: string | undefined, support: Extension, text: string, expected: string) => {
    const v = make(text, [support, prefs(language, {})]);
    type(v, "<");
    expect(show(v)).toBe(expected);
  };

  const JAVA = java();
  const TS = javascript({ typescript: true });
  const TSX = javascript({ jsx: true, typescript: true });
  const JS = javascript();
  const KOTLIN = StreamLanguage.define(interpolationParser(kotlin, "Kotlin"));
  const CSHARP = StreamLanguage.define(interpolationParser(csharp, "C#"));
  let RUST: LanguageSupport;
  let CPP: LanguageSupport;
  beforeAll(async () => {
    RUST = (await cmLanguages.find((l) => l.name === "Rust")!.load()) as LanguageSupport;
    CPP = (await cmLanguages.find((l) => l.name === "C++")!.load()) as LanguageSupport;
  });

  /** Types `<` over the given `[anchor, head]` ranges; returns the doc and the resulting ranges. */
  const over = (support: Extension, exts: Extension, doc: string, ranges: [number, number][]) => {
    const v = make(doc, [support, exts, EditorState.allowMultipleSelections.of(true)]);
    v.dispatch({ selection: EditorSelection.create(ranges.map(([a, h]) => EditorSelection.range(a, h))) });
    type(v, "<");
    return { doc: v.state.doc.toString(), ranges: v.state.selection.ranges.map((r) => [r.anchor, r.head]) };
  };

  it("wraps a selection in <> and keeps it selected", () => {
    const doc = "type A = KArray<Raw>;";
    expect(over(TS, prefs("typescript"), doc, [[16, 19]])).toEqual({
      doc: "type A = KArray<<Raw>>;",
      ranges: [[17, 20]],
    });
    // A backwards selection keeps its direction.
    expect(over(TS, prefs("typescript"), doc, [[19, 16]]).ranges).toEqual([[20, 17]]);
  });

  it("wraps a selection where < never pairs: values, strings, languages without a rule", () => {
    expect(over(TS, prefs("typescript"), "a + b", [[4, 5]]).doc).toBe("a + <b>");
    expect(over(TS, prefs("typescript"), 'x = "ab"', [[5, 7]]).doc).toBe('x = "<ab>"');
    expect(over([], prefs("python"), "ab", [[0, 2]]).doc).toBe("<ab>");
    expect(over([], prefs(undefined), "ab", [[0, 2]]).doc).toBe("<ab>");
  });

  it("wraps every selection, and leaves a mix of selections and carets alone", () => {
    expect(
      over(TS, prefs("typescript"), "ab cd", [
        [0, 2],
        [3, 5],
      ]),
    ).toEqual({
      doc: "<ab> <cd>",
      ranges: [
        [1, 3],
        [6, 8],
      ],
    });
    expect(
      over(TS, prefs("typescript"), "ab cd", [
        [0, 2],
        [4, 4],
      ]).doc,
    ).toBe("< c<d");
  });

  it("replaces a selected comparison operator, but wraps it in a string", () => {
    expect(over(TS, prefs("typescript"), "a >= b", [[2, 4]]).doc).toBe("a < b");
    expect(over(TS, prefs("typescript"), "a !== b", [[2, 5]]).doc).toBe("a < b");
    expect(over(TS, prefs("typescript"), 'x = ">="', [[5, 7]]).doc).toBe('x = "<>=>"');
  });

  it("replaces the selection with < when Surround selection is off", () => {
    expect(over(TS, prefs("typescript", { surroundSelection: false }), "a + b", [[4, 5]]).doc).toBe("a + <");
  });

  it("wraps a selection with pair brackets off", () => {
    expect(over(TS, prefs("typescript", { pairBrackets: false }), "a + b", [[4, 5]]).doc).toBe("a + <b>");
  });

  it("pairs include brackets in C and C++, and template arguments in C++", () => {
    pair("c", CPP, "#include |", "#include <|>");
    pair("cpp", CPP, "#include |", "#include <|>");
    pair("cpp", CPP, "std::vector|", "std::vector<|>");
    pair("cpp", CPP, "auto p = std::make_unique|", "auto p = std::make_unique<|>");
    pair("cpp", CPP, "auto n = static_cast|", "auto n = static_cast<|>");
    pair("cpp", CPP, "template |", "template <|>");
    pair("cpp", CPP, "Box|", "Box<|>");
  });

  it("does not pair comparisons, shifts or macros in C and C++", () => {
    pair("c", CPP, "int f() { return a |", "int f() { return a <|");
    pair("cpp", CPP, "for (int i = 0; i|", "for (int i = 0; i<|");
    pair("cpp", CPP, "std::cout |", "std::cout <|");
    pair("cpp", CPP, "if (x < MAX|", "if (x < MAX<|");
  });

  it("pairs after a type name in Java: fields, type arguments and class declarations", () => {
    pair("java", JAVA, "class Box|", "class Box<|>");
    pair("java", JAVA, "class A {\n  java.util.List|\n}", "class A {\n  java.util.List<|>\n}");
    pair("java", JAVA, "class A {\n  java.util.Map<String, |\n}", "class A {\n  java.util.Map<String, <|>\n}");
    pair("java", JAVA, "class A extends Comparable|", "class A extends Comparable<|>");
  });

  it("pairs Java explicit type arguments after a dot, and class-like names, as IDEA", () => {
    const m = (body: string) => `class A {\n  void f() {\n    ${body}\n  }\n}`;
    pair("java", JAVA, m("var x = Collections.|"), m("var x = Collections.<|>"));
    pair("java", JAVA, m("var x = Stream.of(1).|"), m("var x = Stream.of(1).<|>"));
    pair("java", JAVA, m("T|"), m("T<|>"));
    pair("java", JAVA, m("Map.Entry|"), m("Map.Entry<|>"));
    pair("java", JAVA, m("DTO| x = null;"), m("DTO<|> x = null;"));
    pair("java", JAVA, m("FooéBC|"), m("FooéBC<|>"));
    pair("java", JAVA, m("List| // names"), m("List<|> // names"));
    pair("java", JAVA, m("Foo|/* c */"), m("Foo<|>/* c */"));
    pair("java", JAVA, m("try {} catch (Foo|"), m("try {} catch (Foo<|>"));
    pair("java", JAVA, m("Foo€Bar|"), m("Foo€Bar<|>"));
    pair("java", JAVA, m("Foo\u0301Bar|"), m("Foo\u0301Bar<|>"));
  });

  it("does not pair comparisons or shifts in Java", () => {
    pair("java", JAVA, "class A {\n  void f() {\n    a |\n  }\n}", "class A {\n  void f() {\n    a <|\n  }\n}");
    pair("java", JAVA, "class A {\n  void f() {\n    i |\n  }\n}", "class A {\n  void f() {\n    i <|\n  }\n}");
    pair("java", JAVA, "class A {\n  void f() {\n    x |\n  }\n}", "class A {\n  void f() {\n    x <|\n  }\n}");
  });

  it("does not pair after a Java constant, or a dot where no type arguments can follow", () => {
    const m = (body: string) => `class A {\n  void f() {\n    ${body}\n  }\n}`;
    pair("java", JAVA, m("if (i < MAX|"), m("if (i < MAX<|"));
    pair("java", JAVA, m("int k = Integer.MAX_VALUE|"), m("int k = Integer.MAX_VALUE<|"));
    const shift = make(m("int m = FLAG|"), [JAVA, prefs("java", {})]);
    type(shift, "<");
    type(shift, "<");
    expect(show(shift)).toBe(m("int m = FLAG<<|"));
    pair("java", JAVA, "import java.util.|", "import java.util.<|");
    pair("java", JAVA, "class A {\n  @Foo.|\n}", "class A {\n  @Foo.<|\n}");
    pair("java", JAVA, "class A implements B.|", "class A implements B.<|");
    pair("java", JAVA, m("double d = 1.|"), m("double d = 1.<|"));
    pair("java", JAVA, m("if (i < Max|Value) {}"), m("if (i < Max<|Value) {}"));
    pair("java", JAVA, m("x = F|oo;"), m("x = F<|oo;"));
    pair("java", JAVA, m("if (i < ÉTAT|"), m("if (i < ÉTAT<|"));
    pair("java", JAVA, m("List |"), m("List <|"));
    pair("java", JAVA, m("x = Foo|€Bar;"), m("x = Foo<|€Bar;"));
    pair("java", JAVA, m("x = Foo|𐐀;"), m("x = Foo<|𐐀;"));
  });

  it("does not pair inside Java strings or comments", () => {
    pair("java", JAVA, 'class A {\n  String s = "abc|";\n}', 'class A {\n  String s = "abc<|";\n}');
    pair("java", JAVA, "class A {\n  void f() {\n    // abc|\n  }\n}", "class A {\n  void f() {\n    // abc<|\n  }\n}");
  });

  it("pairs type positions in TypeScript but not expressions", () => {
    pair("typescript", TS, "const a: Array|", "const a: Array<|>");
    pair("typescript", TS, "const a = new Array|", "const a = new Array<|>");
    pair("typescript", TS, "const a: Map<string, |", "const a: Map<string, <|>");
    pair("typescript", TS, "function f|", "function f<|>");
    pair("typescript", TS, "if (a |", "if (a <|");
    pair("typescript", TS, "const y = x |", "const y = x <|");
    pair("typescript", TS, 'const s = "abc|"', 'const s = "abc<|"');
  });

  it("never pairs JSX / HTML tags in TSX", () => {
    pair("typescriptreact", TSX, "const x = |", "const x = <|");
    pair("typescriptreact", TSX, "return |", "return <|");
    // Type syntax still pairs there.
    pair("typescriptreact", TSX, "const a: Array|", "const a: Array<|>");
  });

  it("pairs Rust type identifiers, fn names and turbofish", () => {
    pair("rust", RUST, "let v: Vec|", "let v: Vec<|>");
    pair("rust", RUST, "let v: Vec<Vec|", "let v: Vec<Vec<|>");
    pair("rust", RUST, "fn f|", "fn f<|>");
    pair("rust", RUST, "let v: Vec<_> = x.iter().collect::|", "let v: Vec<_> = x.iter().collect::<|>");
  });

  it("does not pair comparisons or shifts in Rust", () => {
    pair("rust", RUST, "fn f() {\n    let c = a |\n}", "fn f() {\n    let c = a <|\n}");
    pair("rust", RUST, "fn f() {\n    while i |\n}", "fn f() {\n    while i <|\n}");
    pair("rust", RUST, "fn f() {\n    let c = x |\n}", "fn f() {\n    let c = x <|\n}");
  });

  it("pairs capitalized type positions in Kotlin (stream parser)", () => {
    pair("kotlin", KOTLIN, "class A {\n  val x: List|\n}", "class A {\n  val x: List<|>\n}");
    pair("kotlin", KOTLIN, "class Box|", "class Box<|>");
    pair("kotlin", KOTLIN, "class Box  |", "class Box  <|>");
    pair("kotlin", KOTLIN, "val box = Bo|x", "val box = Bo<|x");
    // Kotlin puts a function's type parameters right after `fun`.
    pair("kotlin", KOTLIN, "fun |", "fun <|>");
    // Lowercase values are comparisons, not types.
    pair("kotlin", KOTLIN, "fun f() {\n  val c = a |\n}", "fun f() {\n  val c = a <|\n}");
    pair("kotlin", KOTLIN, "fun f() {\n  val c = count|\n}", "fun f() {\n  val c = count<|\n}");
    // …but a generic factory call written against its `<` takes type arguments.
    pair("kotlin", KOTLIN, "fun f() {\n  val v = mutableListOf|\n}", "fun f() {\n  val v = mutableListOf<|>\n}");
    pair("kotlin", KOTLIN, "fun f() {\n  val m = emptyMap|\n}", "fun f() {\n  val m = emptyMap<|>\n}");
    pair("kotlin", KOTLIN, "fun f() {\n  val ok = listOf |\n}", "fun f() {\n  val ok = listOf <|\n}");
  });

  it("pairs a string template's braces", () => {
    const v = make('fun f() {\n  val s = "$|"\n}', [KOTLIN, prefs("kotlin", {})]);
    type(v, "{");
    expect(show(v)).toBe('fun f() {\n  val s = "${|}"\n}');
    const outside = make("fun f() {\n  val s = $|x\n}", [KOTLIN, prefs("kotlin", {})]);
    type(outside, "{");
    expect(show(outside)).toBe("fun f() {\n  val s = ${|x\n}");
  });

  it("does not pair a template brace after an escaped dollar sign", () => {
    const typed = (text: string) => {
      const v = make(text, [JS, prefs("javascript", {})]);
      type(v, "{");
      return show(v);
    };
    expect(typed("const s = `$|`;")).toBe("const s = `${|}`;");
    expect(typed("const s = `a\\$|`;")).toBe("const s = `a\\${|`;");
    expect(typed("const s = `a\\\\$|`;")).toBe("const s = `a\\\\${|}`;");
    expect(typed("const s = `\\n$|`;")).toBe("const s = `\\n${|}`;");
    expect(typed("const s = `${a}\\$|`;")).toBe("const s = `${a}\\${|`;");
  });

  it("still pairs a template brace after a backslash in a Kotlin raw string", () => {
    const v = make('val s = """C:\\$|"""', [KOTLIN, prefs("kotlin", {})]);
    type(v, "{");
    expect(show(v)).toBe('val s = """C:\\${|}"""');
  });

  it("pairs capitalized type positions in C# (stream parser)", () => {
    pair("csharp", CSHARP, "class A {\n  List|\n}", "class A {\n  List<|>\n}");
    pair("csharp", CSHARP, "class Box|", "class Box<|>");
    pair(
      "csharp",
      CSHARP,
      "class A {\n  void F() {\n    var c = a |\n  }\n}",
      "class A {\n  void F() {\n    var c = a <|\n  }\n}",
    );
  });

  it("languages without a rule never pair, even outside type syntax", () => {
    pair("javascript", JS, "let y = a|", "let y = a<|");
    pair(undefined, JS, "let y = List|", "let y = List<|");
  });

  it("needs the Insert pair bracket option on", () => {
    const v = make("class A {\n  java.util.List|\n}", [JAVA, prefs("java", { pairBrackets: false })]);
    type(v, "<");
    expect(show(v)).toBe("class A {\n  java.util.List<|\n}");
  });

  it("typing > steps over the inserted one, including out of nested pairs", () => {
    const v = make("class A {\n  java.util.Map|\n}", [JAVA, prefs("java", {})]);
    type(v, "<");
    expect(show(v)).toBe("class A {\n  java.util.Map<|>\n}");
    type(v, "String, java.util.List");
    expect(show(v)).toBe("class A {\n  java.util.Map<String, java.util.List|>\n}");
    type(v, "<");
    expect(show(v)).toBe("class A {\n  java.util.Map<String, java.util.List<|>>\n}");
    type(v, ">");
    expect(show(v)).toBe("class A {\n  java.util.Map<String, java.util.List<>|>\n}");
    type(v, ">");
    expect(show(v)).toBe("class A {\n  java.util.Map<String, java.util.List<>>|\n}");
    // A third > has no pair left to step over and inserts.
    type(v, ">");
    expect(show(v)).toBe("class A {\n  java.util.Map<String, java.util.List<>>>|\n}");
  });

  it("a > typed ahead of an existing, not-inserted > is kept as-is", () => {
    const v = make("class A {\n  java.util.List<String|>\n}", [JAVA, prefs("java", {})]);
    type(v, ">");
    expect(show(v)).toBe("class A {\n  java.util.List<String>|>\n}");
  });

  it("pairs step out with Tab via the PAIRS table", () => {
    const v = make("class A {\n  java.util.List|\n}", [JAVA, prefs("java", {})]);
    type(v, "<");
    expect(insertTab(v)).toBe(true);
    expect(show(v)).toBe("class A {\n  java.util.List<>|\n}");
    // Once out, Tab inserts whitespace again.
    insertTab(v);
    expect(show(v)).toBe("class A {\n  java.util.List<>  |\n}");
  });

  describe("Backspace", () => {
    /** Backspace through the editor's keymaps: prefs', then setup's pair deletion and base keys. */
    const press = (v: EditorView, key: string) => runScopeHandlers(v, new KeyboardEvent("keydown", { key }), "editor");
    const backspace = (v: EditorView) => press(v, "Backspace");
    /** The editor's own extensions (`baseExtensions`, as an editor slot builds them). */
    const view = (language: string, support: Extension, text: string, extra: Extension = [], keys = {}) =>
      make(text, [
        baseExtensions({
          ctx: { doc: 1, path: "", language, uiMode: null, readOnly: false },
          settings: { smartKeys: keys } as unknown as EditorSettings,
          info: { id: language } as SetupOptions["info"],
          language: null,
          docLength: text.length,
          contributions: [],
        }),
        support,
        extra,
      ]);
    /** Types `<` at the caret, then Backspace. */
    const typedThenDeleted = (language: string, support: Extension, text: string) => {
      const v = view(language, support, text);
      type(v, "<");
      expect(show(v)).toContain("<|>");
      backspace(v);
      return show(v);
    };

    it("deletes an inserted <> as one, in every language that pairs it", () => {
      const field = "class A {\n  java.util.List|\n}";
      expect(typedThenDeleted("java", JAVA, field)).toBe(field);
      expect(typedThenDeleted("kotlin", KOTLIN, "class A {\n  val x: List|\n}")).toBe("class A {\n  val x: List|\n}");
      expect(typedThenDeleted("csharp", CSHARP, "class A {\n  List|\n}")).toBe("class A {\n  List|\n}");
      expect(typedThenDeleted("typescript", TS, "const a: Array|")).toBe("const a: Array|");
      expect(typedThenDeleted("typescriptreact", TSX, "const a: Array|")).toBe("const a: Array|");
      expect(typedThenDeleted("rust", RUST, "let v: Vec|")).toBe("let v: Vec|");
      expect(typedThenDeleted("cpp", CPP, "std::vector|")).toBe("std::vector|");
      expect(typedThenDeleted("c", CPP, "#include |")).toBe("#include |");
      expect(typedThenDeleted("objective-c", CPP, "#include |")).toBe("#include |");
      expect(typedThenDeleted("objective-cpp", CPP, "std::vector|")).toBe("std::vector|");
      // A `<` earlier in the statement does not keep an inserted pair's `>`.
      expect(typedThenDeleted("typescript", TS, "const small = a < b\nconst xs: Array|")).toBe(
        "const small = a < b\nconst xs: Array|",
      );
      expect(typedThenDeleted("kotlin", KOTLIN, "val small = a < b\nval xs: List|")).toBe(
        "val small = a < b\nval xs: List|",
      );
      expect(typedThenDeleted("c", CPP, "#if A < B\n#include |")).toBe("#if A < B\n#include |");
    });

    it("keeps an outer pair's > when the caret's < has none of its own", () => {
      const v = view("java", JAVA, "class A {\n  java.util.List|\n}");
      type(v, "<");
      type(v, "Set");
      type(v, "<");
      press(v, "Delete");
      expect(show(v)).toBe("class A {\n  java.util.List<Set<|>\n}");
      backspace(v);
      expect(show(v)).toBe("class A {\n  java.util.List<Set|>\n}");
      // A second `<` typed inside an include's pair is not paired; the pair keeps its `>`.
      const inc = view("c", CPP, "#include |");
      type(inc, "<");
      type(inc, "<");
      expect(show(inc)).toBe("#include <<|>");
      backspace(inc);
      expect(show(inc)).toBe("#include <|>");
    });

    it("deletes the pair again once what was typed inside is deleted", () => {
      const v = view("java", JAVA, "class A {\n  java.util.List|\n}");
      type(v, "<");
      type(v, "S");
      backspace(v);
      expect(show(v)).toBe("class A {\n  java.util.List<|>\n}");
      backspace(v);
      expect(show(v)).toBe("class A {\n  java.util.List|\n}");
    });

    it("deletes a typed <> too where the language pairs <, as IDEA, but not a comparison or a literal", () => {
      const deleted = (text: string) => {
        const v = view("java", JAVA, text);
        backspace(v);
        return show(v);
      };
      expect(deleted("class A {\n  java.util.List<|>\n}")).toBe("class A {\n  java.util.List|\n}");
      expect(deleted("class A {\n  java.util.Map<java.util.List<|>> m;\n}")).toBe(
        "class A {\n  java.util.Map<java.util.List|> m;\n}",
      );
      expect(deleted("class A {\n  void f() {\n    var a = new java.util.ArrayList<|>();\n  }\n}")).toBe(
        "class A {\n  void f() {\n    var a = new java.util.ArrayList|();\n  }\n}",
      );
      expect(deleted("class A {\n  void f() {\n    var x = Collections.<|>emptyList();\n  }\n}")).toBe(
        "class A {\n  void f() {\n    var x = Collections.|emptyList();\n  }\n}",
      );
      expect(deleted('class A {\n  String s = "List<|>";\n}')).toBe('class A {\n  String s = "List|>";\n}');
      expect(deleted("class A {\n  // List<|>\n}")).toBe("class A {\n  // List|>\n}");
      // A comparison: `<` is not paired there, so the `>` typed after it stays.
      const cmp = view("java", JAVA, "class A {\n  boolean b = a |\n}");
      type(cmp, "<");
      type(cmp, ">");
      cmp.dispatch({ selection: { anchor: cmp.state.selection.main.head - 1 } });
      backspace(cmp);
      expect(show(cmp)).toBe("class A {\n  boolean b = a |>\n}");
    });

    it("deletes a typed <> by the same rules in the other languages", () => {
      const deleted = (language: string, support: Extension, text: string) => {
        const v = view(language, support, text);
        backspace(v);
        return show(v);
      };
      expect(deleted("typescript", TS, "let m: Map<string, Array<|>>;")).toBe("let m: Map<string, Array|>;");
      expect(deleted("typescript", TS, "if (a <|> b) {}")).toBe("if (a |> b) {}");
      expect(deleted("rust", RUST, "let m: HashMap<K, Vec<|>>;")).toBe("let m: HashMap<K, Vec|>;");
      expect(deleted("kotlin", KOTLIN, "class A {\n  val x: List<|>\n}")).toBe("class A {\n  val x: List|\n}");
      expect(deleted("csharp", CSHARP, "class A {\n  List<|> x;\n}")).toBe("class A {\n  List| x;\n}");
      expect(deleted("typescriptreact", TSX, "const a: Array<|> = null;")).toBe("const a: Array| = null;");
      expect(deleted("cpp", CPP, "std::vector<|> v;")).toBe("std::vector| v;");
      expect(deleted("c", CPP, "#include <|>")).toBe("#include |");
      expect(deleted("c", CPP, "#define MIN(a, b) ((a) < (b) ? (a) : (b))\n#include <|>")).toBe(
        "#define MIN(a, b) ((a) < (b) ? (a) : (b))\n#include |",
      );
      expect(deleted("objective-c", CPP, "#include <|>")).toBe("#include |");
      expect(deleted("objective-cpp", CPP, "std::vector<|> v;")).toBe("std::vector| v;");
      expect(deleted("kotlin", KOTLIN, "fun f() {\n  val b = a <|> c\n}")).toBe("fun f() {\n  val b = a |> c\n}");
      expect(deleted("java", JAVA, "class A {\n  Runnable r = () -<|> 1;\n}")).toBe(
        "class A {\n  Runnable r = () -|> 1;\n}",
      );
    });

    it("leaves a JSX fragment's <>", () => {
      const v = view("typescriptreact", TSX, "const x = <|></>;");
      backspace(v);
      expect(show(v)).toBe("const x = |></>;");
    });

    it("goes as an inserted () does under every Unindent on Backspace mode", () => {
      for (const backspaceUnindent of ["autoindent", "nearest", "none"]) {
        const deleted = (open: string) => {
          const v = view("java", JAVA, "class A {\n  java.util.List|\n}", [], { backspaceUnindent });
          type(v, open);
          backspace(v);
          return show(v);
        };
        expect(deleted("<")).toBe(deleted("(").replace(")", ">"));
      }
    });

    it("deletes the pair after the caret steps out of it and back", () => {
      const v = view("java", JAVA, "class A {\n  java.util.List|\n}");
      type(v, "<");
      type(v, ">");
      v.dispatch({ selection: { anchor: v.state.selection.main.head - 1 } });
      backspace(v);
      expect(show(v)).toBe("class A {\n  java.util.List|\n}");
    });

    it("deletes an inserted <> and a () under other carets together, as two brackets", () => {
      const text = "class A {\n  java.util.List| a;\n  void f() {}\n}";
      for (const main of [0, 1]) {
        for (const hungry of [false, true]) {
          const v = view("java", JAVA, text);
          type(v, "<");
          const parens = v.state.doc.toString().indexOf("()") + 1;
          const angle = v.state.selection.main.head;
          v.dispatch({
            selection: EditorSelection.create([EditorSelection.cursor(angle), EditorSelection.cursor(parens)], main),
          });
          if (hungry) hungryBackspace(v);
          else backspace(v);
          expect(show(v)).toBe("class A {\n  java.util.List| a;\n  void f| {}\n}");
          undo(v);
          expect(v.state.doc.toString()).toBe("class A {\n  java.util.List<> a;\n  void f() {}\n}");
        }
      }
      // A comparison's `<>` among them: nothing goes as a pair, as with any caret outside a pair.
      const cmp = view("java", JAVA, "class A {\n  boolean b = a <|> c;\n  void f(|) {}\n}");
      backspace(cmp);
      expect(show(cmp)).toBe("class A {\n  boolean b = a |> c;\n  void f|) {}\n}");
    });

    it("with several carets, deletes the pairs only when every caret is inside one", () => {
      const both = view("java", JAVA, "class A {\n  java.util.List| a;\n  java.util.Set| b;\n}");
      type(both, "<");
      backspace(both);
      expect(show(both)).toBe("class A {\n  java.util.List| a;\n  java.util.Set| b;\n}");
      const mixed = view("java", JAVA, "class A {\n  java.util.List| a;\n  java.util.Set| b;\n}");
      type(mixed, "<");
      mixed.dispatch({ changes: { from: mixed.state.selection.ranges[1]!.head + 1, insert: " x" } });
      mixed.dispatch({
        selection: EditorSelection.create([
          EditorSelection.cursor(mixed.state.selection.ranges[0]!.head),
          EditorSelection.cursor(mixed.state.doc.toString().indexOf(" x") + 2),
        ]),
      });
      backspace(mixed);
      expect(show(mixed)).toBe("class A {\n  java.util.List|> a;\n  java.util.Set<> | b;\n}");
    });

    it("is one undo step", () => {
      const v = view("java", JAVA, "class A {\n  java.util.List|\n}");
      type(v, "<");
      v.dispatch({ annotations: isolateHistory.of("full") });
      backspace(v);
      undo(v);
      expect(show(v)).toBe("class A {\n  java.util.List<|>\n}");
    });

    it("Hungry Backspace deletes the inserted pair as it does ()", () => {
      const v = view("java", JAVA, "class A {\n  java.util.List|\n}");
      type(v, "<");
      expect(hungryBackspace(v)).toBe(true);
      expect(show(v)).toBe("class A {\n  java.util.List|\n}");
    });
  });
});

describe("semicolon at statement end", () => {
  const prefs = (language: string | undefined, smartKeys: Record<string, unknown> = {}) =>
    prefsExtension({
      prefs: validateEditorExtras({ smartKeys }),
      path: "",
      showWhitespace: false,
      hardWrapAt: 120,
      readOnly: false,
      language,
    });

  const type = (v: EditorView, ch: string) => {
    const r = v.state.selection.main;
    const insert = () => v.state.update(v.state.replaceSelection(ch), { userEvent: "input.type" });
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, r.from, r.to, ch, insert)))
      v.dispatch(v.state.replaceSelection(ch), { userEvent: "input.type" });
  };

  const JAVA = java();
  const JS = javascript();
  const CSHARP = StreamLanguage.define(interpolationParser(csharp, "C#"));
  /** A Java statement inside a method body. */
  const inJava = (body: string) => `class A {\n  void f() {\n    ${body}\n  }\n}`;

  const semi = (language: string | undefined, support: Extension, text: string, expected: string, keys = {}) => {
    const v = make(text, [support, prefs(language, keys)]);
    type(v, ";");
    expect(show(v)).toBe(expected);
  };
  const stmt = (body: string, expected: string) => semi("java", JAVA, inJava(body), inJava(expected));

  it("moves ; typed before the closing parenthesis to the end of the statement", () => {
    stmt('System.out.println("hello world"|)', 'System.out.println("hello world");|');
    stmt("foo(|)", "foo();|");
    stmt("int n = size(list|)", "int n = size(list);|");
    stmt("return compute(a, b|)", "return compute(a, b);|");
  });

  it("steps over every closing parenthesis of nested calls", () => {
    stmt("foo(bar(baz|))", "foo(bar(baz));|");
    stmt("foo(bar(baz)|)", "foo(bar(baz));|");
    stmt("list.forEach(x -> use(x|))", "list.forEach(x -> use(x));|");
  });

  it("puts ; right after the parenthesis, before trailing whitespace", () => {
    stmt("foo(x|)   ", "foo(x);|   ");
  });

  it("completes a call whose arguments span lines", () => {
    stmt("foo(a,\n        b|)", "foo(a,\n        b);|");
  });

  it("completes a do-while condition", () => {
    stmt("do {\n    } while (more(|))", "do {\n    } while (more());|");
  });

  it("works in JavaScript and TypeScript", () => {
    semi("javascript", JS, "console.log(x|)", "console.log(x);|");
    semi("typescript", javascript({ typescript: true }), "const n: number = f(a|)", "const n: number = f(a);|");
  });

  it("works with stream parsers and without a syntax tree", () => {
    semi("csharp", CSHARP, "Console.WriteLine(x|)", "Console.WriteLine(x);|");
    semi("c", [], 'printf("%d", n|)', 'printf("%d", n);|');
  });

  it("types a plain ; in comments, literals and directives without a Lezer tree", () => {
    const lineComments = EditorState.languageData.of(() => [{ commentTokens: { line: "//" } }]);
    semi("c", lineComments, "f(); // call(x|)", "f(); // call(x;|)");
    semi("c", [], "#define CALL(x|)", "#define CALL(x;|)");
    semi("c", [], " * call(x|)", " * call(x;|)");
    semi("java", [], "@Deprecated(x|)", "@Deprecated(x;|)");
    semi("csharp", CSHARP, 'var s = @"call(x|)\n";', 'var s = @"call(x;|)\n";');
  });

  it("types a plain ; at the end of the line or before other code", () => {
    stmt("foo(x)|", "foo(x);|");
    stmt("foo(x|);", "foo(x;|);");
    stmt("foo(a|, b)", "foo(a;|, b)");
    stmt("foo(x|) + 1", "foo(x;|) + 1");
    stmt("foo(x|) // note", "foo(x;|) // note");
  });

  it("types a plain ; in strings and comments", () => {
    stmt("// call(x|)", "// call(x;|)");
    semi("java", JAVA, "class A {\n  /**\n   * call(x|)\n   */\n}", "class A {\n  /**\n   * call(x;|)\n   */\n}");
    semi("javascript", JS, "const s = `call(x|)\n`", "const s = `call(x;|)\n`");
  });

  it("types a plain ; in for headers, try-with-resources and other control statements", () => {
    stmt("for (int i = 0|)", "for (int i = 0;|)");
    stmt("for (int i = size(a|))", "for (int i = size(a;|))");
    stmt("try (var r = open(path|))", "try (var r = open(path;|))");
    stmt("if (ready(x|))", "if (ready(x;|))");
    stmt("} else if (ready(x|))", "} else if (ready(x;|))");
    stmt("while (next(|))", "while (next(;|))");
    stmt("switch (kind(x|))", "switch (kind(x;|))");
    stmt("synchronized (lock(|))", "synchronized (lock(;|))");
  });

  it("types a plain ; in declarations and annotations", () => {
    semi("java", JAVA, "class A {\n  void run(int a|)\n  {\n  }\n}", "class A {\n  void run(int a;|)\n  {\n  }\n}");
    semi(
      "java",
      JAVA,
      "class A {\n  @SuppressWarnings(x|)\n  void f() {}\n}",
      "class A {\n  @SuppressWarnings(x;|)\n  void f() {}\n}",
    );
    semi("javascript", JS, "function f(a|)", "function f(a;|)");
  });

  it("types a plain ; when the statement continues on the next line", () => {
    stmt("builder.add(x|)\n        .build();", "builder.add(x;|)\n        .build();");
    stmt("boolean ok = check(a|)\n        && check(b);", "boolean ok = check(a;|)\n        && check(b);");
  });

  it("only applies to languages that end statements with ;", () => {
    semi("python", [], "print(x|)", "print(x;|)");
  });

  it("is off when the Smart Keys option is cleared", () => {
    semi("java", JAVA, inJava("foo(x|)"), inJava("foo(x;|)"), { semicolonAtStatementEnd: false });
  });

  it("moves ; for every caret", () => {
    const v = make(inJava("foo(a|)\n    bar(b|)"), [JAVA, prefs("java")]);
    type(v, ";");
    expect(show(v)).toBe(inJava("foo(a);|\n    bar(b);|"));
  });

  it("is one undoable step", () => {
    const v = make(inJava("foo(x|)"), [JAVA, prefs("java"), history()]);
    type(v, ";");
    undo(v);
    expect(show(v)).toBe(inJava("foo(x|)"));
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { history, redo, undo } from "@codemirror/commands";
import { validateEditorExtras } from "@/platform/editorSettings";
import { copiedText } from "../clipboardHistory";
import { dispatchPaste } from "./clipboard";
import { findLanguageDescription, loadSupport } from "./languages";
import { prefsExtension } from "./prefs";
import { sqlBackslashEscapes, stringClipboard } from "./stringClipboard";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((view) => view.destroy()));

const modes = [
  ["Java", "java"],
  ["Kotlin", "kotlin"],
  ["JavaScript", "javascript"],
  ["TypeScript", "typescript"],
  ["JSX", "javascriptreact"],
  ["TSX", "typescriptreact"],
  ["Python", "python"],
  ["Rust", "rust"],
  ["Go", "go"],
  ["C", "c"],
  ["C++", "cpp"],
  ["C#", "csharp"],
  ["Swift", "swift"],
  ["Ruby", "ruby"],
] as const;

async function make(mode: string, language: string, marked: string, settings: unknown = {}) {
  const support = await loadSupport(findLanguageDescription(mode, "")!);
  const ranges: ReturnType<typeof EditorSelection.cursor>[] = [];
  let doc = "";
  let anchor = 0;
  for (const ch of marked) {
    if (ch === "|") ranges.push(EditorSelection.cursor(doc.length));
    else if (ch === "«") anchor = doc.length;
    else if (ch === "»") ranges.push(EditorSelection.range(anchor, doc.length));
    else doc += ch;
  }
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      selection: EditorSelection.create(ranges),
      extensions: [
        support!,
        EditorState.allowMultipleSelections.of(true),
        history(),
        prefsExtension({
          prefs: validateEditorExtras(settings),
          path: "",
          showWhitespace: false,
          hardWrapAt: 120,
          readOnly: false,
          language,
        }),
      ],
    }),
  });
  views.push(view);
  ensureSyntaxTree(view.state, doc.length, 1000);
  return view;
}

describe("string clipboard", () => {
  it.each(modes)("%s escapes ordinary pastes into a string", async (mode, language) => {
    const view = await make(mode, language, 'value = "|"');
    dispatchPaste(view, 'say "hi"\\path\tnext');
    expect(view.state.doc.toString()).toBe('value = "say \\"hi\\"\\\\path\\tnext"');
  });

  it.each(modes.filter(([, language]) => !/script(react)?$/.test(language)))(
    "%s keeps a multi-line paste in one string",
    async (mode, language) => {
      const view = await make(mode, language, 'value = "|"');
      dispatchPaste(view, "one\n  two\n");
      expect(view.state.doc.toString()).toBe('value = "one\\n  two\\n"');
    },
  );

  describe.each([
    ["JavaScript", "javascript"],
    ["TypeScript", "typescript"],
    ["JSX", "javascriptreact"],
    ["TSX", "typescriptreact"],
  ])("multi-line paste into a %s string", (mode, language) => {
    const paste = async (source: string, text: string, settings?: unknown) => {
      const view = await make(mode, language, source, settings);
      dispatchPaste(view, text);
      return view;
    };

    it.each(["none", "indentBlock", "indentEachLine"])(
      "joins the lines with + and keeps their indentation in the value (reformat: %s)",
      async (reformatOnPaste) => {
        const view = await paste('const script = "|";', "if (ready) {\n  run();\n}", {
          smartKeys: { reformatOnPaste },
        });
        const expected = 'const script = "if (ready) {\\n" +\n  "  run();\\n" +\n  "}";';
        expect(view.state.doc.toString()).toBe(expected);
        expect(view.state.selection.main.head).toBe(expected.length - 2);
        expect(undo(view)).toBe(true);
        expect(view.state.doc.toString()).toBe('const script = "";');
      },
    );

    it("keeps the value: text around the caret, blank lines, quotes, backslashes", async () => {
      const text = `\n'a' "b"\n\n\\d\t\u2028\r\n  end`;
      const view = await paste("f('before |after')", text);
      let value: unknown;
      new Function("f", view.state.doc.toString())((v: unknown) => (value = v));
      expect(value).toBe(`before ${text.replace("\r\n", "\n")}after`);
      expect(view.state.doc.lines).toBe(5);
    });

    it("indents from the line of the string", async () => {
      const view = await paste("{\n    f('|');\n}", "a\nb");
      expect(view.state.doc.toString()).toBe("{\n    f('a\\n' +\n      'b');\n}");
    });

    it("doesn't split one line with a trailing line break", async () => {
      const view = await paste('value = "|x"', "one\n");
      expect(view.state.doc.toString()).toBe('value = "one\\nx"');
    });

    it("splits a paste in a document with CRLF line endings", async () => {
      const view = new EditorView({
        parent: document.body,
        state: EditorState.create({
          doc: 'value = ""',
          selection: { anchor: 9 },
          extensions: [
            (await loadSupport(findLanguageDescription(mode, "")!))!,
            EditorState.lineSeparator.of("\r\n"),
            stringClipboard(language),
          ],
        }),
      });
      views.push(view);
      dispatchPaste(view, "one\r\ntwo");
      expect(view.state.doc.toJSON()).toEqual(['value = "one\\n" +', '  "two"']);
    });

    it.each([
      'f("|")',
      'x = ["|"]',
      'x = { key: "|" }',
      'x = a + "|" + b',
      'x = a && "|"',
      'x = a === "|"',
      'x = a ? "|" : b',
      'x = () => "|"',
      'x = (a = "|") => a',
      "x = `${'|'}`",
      'class A { a = "|" }',
      'export default "|"',
      'x = a["|"]',
    ])("splits where a concatenation fits: %s", async (source) => {
      const quote = source[source.indexOf("|") - 1]!;
      const view = await paste(source, "one\ntwo");
      const split = `one\\n${quote} +\n  ${quote}two`;
      expect(view.state.doc.toString()).toBe(source.replace(/\|(?=["'])/, () => split));
    });

    it.each([
      ['x = "abc|".split("a");', 'x = "abcone\\ntwo".split("a");'],
      ['x = "abc|" * 3;', 'x = "abcone\\ntwo" * 3;'],
      ['x = "abc|";', 'x = "abcone\\n" +\n  "two";'],
    ])("sees what follows the string where the document isn't parsed yet: %s", async (source, expected) => {
      const before = "f(1);\n".repeat(1000);
      const at = source.indexOf("|");
      const view = new EditorView({
        parent: document.body,
        state: EditorState.create({
          doc: before + source.replace("|", "") + "\n" + before,
          selection: { anchor: before.length + at },
          extensions: [(await loadSupport(findLanguageDescription(mode, "")!))!, stringClipboard(language)],
        }),
      });
      views.push(view);
      expect(syntaxTreeAvailable(view.state, before.length)).toBe(false);
      // The parser's time budget must not run out on a slow machine.
      const clock = vi.spyOn(Date, "now").mockReturnValue(0);
      dispatchPaste(view, "one\ntwo");
      clock.mockRestore();
      expect(view.state.sliceDoc(before.length, before.length + expected.length)).toBe(expected);
    });

    it.each([
      'x = "|".split("a")',
      'x = "|"[0]',
      'x = a - "|"',
      'x = typeof "|"',
      'import a from "|"',
      'export * from "|"',
      'x = { "|": 1 }',
      'const { "|": a } = b',
      'class A { "|" = 1 }',
      '"|";',
    ])("keeps one string where a concatenation would change the code: %s", async (source) => {
      const view = await paste(source, "one\ntwo");
      expect(view.state.doc.toString()).toBe(source.replace(/\|(?=["'])/, "one\\ntwo"));
    });
  });

  it.each(['let a: "|"', 'x = "|" as const', 'x = "|"!', 'enum E { A = "|" }', 'f<"|">()'])(
    "keeps one string in TypeScript-only positions: %s",
    async (source) => {
      const view = await make("TypeScript", "typescript", source);
      dispatchPaste(view, "one\ntwo");
      expect(view.state.doc.toString()).toBe(source.replace("|", "one\\ntwo"));
    },
  );

  it.each([
    ["JSX", "javascriptreact"],
    ["TSX", "typescriptreact"],
  ])("escapes a paste into an expression in %s markup, not into an attribute or text", async (mode, language) => {
    const settings = { smartKeys: { reformatOnPaste: "none" } };
    const paste = async (source: string) => {
      const view = await make(mode, language, source, settings);
      dispatchPaste(view, "C:\\a\nb");
      return view.state.doc.toString();
    };
    expect(await paste('x = <a title={"|"} />;')).toBe('x = <a title={"C:\\\\a\\n" +\n  "b"} />;');
    expect(await paste('x = <a>{"|"}</a>;')).toBe('x = <a>{"C:\\\\a\\n" +\n  "b"}</a>;');
    // An attribute's value and text have no backslash escapes.
    expect(await paste('x = <a title="|" />;')).toBe('x = <a title="C:\\a\nb" />;');
    expect(await paste('x = <a>"|"</a>;')).toBe('x = <a>"C:\\a\nb"</a>;');
    const copied = await make(mode, language, 'x = <a title="«C:\\new»" />;');
    expect(copiedText(copied.state)).toBe("C:\\new");
  });

  it.each([
    ["JSX", "javascriptreact", 'x = <a title="|">'],
    ["JSX", "javascriptreact", 'function A() {\n  return <a href={b} data-id="|">\n}'],
    ["JSX", "javascriptreact", "x = <a\n  onClick={() => f(1)}\n  title='|'\n"],
    ["TSX", "typescriptreact", 'x = <Foo<T> title="|">y</Foo>;'],
    ["TSX", "typescriptreact", 'x = <Foo<string> a={1} title="|" />;'],
  ])("leaves an attribute alone where %s markup isn't parsed as such: %s %s", async (mode, language, source) => {
    const view = await make(mode, language, source, { smartKeys: { reformatOnPaste: "none" } });
    dispatchPaste(view, "C:\\a\nb");
    expect(view.state.doc.toString()).toBe(source.replace("|", () => "C:\\a\nb"));
    const at = source.indexOf("|");
    view.dispatch({ selection: { anchor: at, head: at + 4 } });
    expect(copiedText(view.state)).toBe("C:\\a");
  });

  it("keeps one string in a language embedded in JavaScript", async () => {
    await loadSupport(findLanguageDescription("SQL", "")!);
    const view = await make("JavaScript", "javascript", "const q = sql`SELECT '|'`;");
    dispatchPaste(view, "one\ntwo");
    expect(view.state.doc.toString()).toBe("const q = sql`SELECT 'one\\ntwo'`;");
  });

  it.each(modes)("%s unescapes copied string contents", async (mode, language) => {
    const view = await make(mode, language, 'value = "«say \\"hi\\"\\\\path\\nnext\\t!»"');
    expect(copiedText(view.state)).toBe('say "hi"\\path\nnext\t!');
  });

  it.each(modes)("%s round-trips pasted control characters and Unicode", async (mode, language) => {
    const view = await make(mode, language, 'value = "|"');
    const text = "😀\0\x01\b\t\f\v\u2028\u2029$";
    dispatchPaste(view, text);
    expect(view.state.doc.lines).toBe(1);
    view.dispatch({ selection: { anchor: 9, head: view.state.doc.length - 1 } });
    expect(copiedText(view.state)).toBe(text);
  });

  it.each([
    ["JavaScript", "javascript"],
    ["TypeScript", "typescript"],
    ["JSX", "javascriptreact"],
    ["TSX", "typescriptreact"],
    ["Python", "python"],
  ])("%s escapes only the single-quoted string's delimiter", async (mode, language) => {
    const view = await make(mode, language, "value = '|'");
    dispatchPaste(view, `say 'hi' and "bye"`);
    expect(view.state.doc.toString()).toBe(`value = 'say \\'hi\\' and "bye"'`);
  });

  it.each(["input.pastePlain", "input.type", "input.drop"])("leaves %s unchanged", async (userEvent) => {
    const view = await make("JavaScript", "javascript", 'value = "|"');
    dispatchPaste(view, '"\\\n', userEvent);
    expect(view.state.doc.toString()).toBe('value = ""\\\n"');
  });

  it.each([
    ["JavaScript", "javascript", "https://example.test"],
    ["TypeScript", "typescript", "https://example.test"],
    ["JSX", "javascriptreact", "https://example.test"],
    ["TSX", "typescriptreact", "https://example.test"],
    ["Python", "python", "https:\\/\\/example.test"],
  ])("%s unescapes an escaped slash only where the language does", async (mode, language, expected) => {
    const view = await make(mode, language, 'value = "«https:\\/\\/example.test»"');
    expect(copiedText(view.state)).toBe(expected);
  });

  it("keeps an escaped slash in a string of a language embedded in JavaScript", async () => {
    // The embedded mode loads lazily; load it first so the first parse mounts it.
    await loadSupport(findLanguageDescription("SQL", "")!);
    const views = await Promise.all(
      ["", "// filler\n".repeat(400)].map((before) =>
        make("JavaScript", "javascript", before + "const q = sql`SELECT '«a\\/b»'`;"),
      ),
    );
    for (const view of views) expect(copiedText(view.state)).toBe("a\\/b");
  });

  it("disables both escaping and unescaping with the setting", async () => {
    const settings = { smartKeys: { escapeOnPaste: false, reformatOnPaste: "none" } };
    const view = await make("Java", "java", 'value = "«a\\nb»"', settings);
    expect(copiedText(view.state)).toBe("a\\nb");
    dispatchPaste(view, '"\\\n');
    expect(view.state.doc.toString()).toBe('value = ""\\\n"');
    expect(validateEditorExtras({}).smartKeys.escapeOnPaste).toBe(true);
  });

  describe("C# and Swift", () => {
    const text = 'say "hi" \\path\\new\t$a {b}';
    const pasted = async (mode: string, language: string, source: string, clip = text) => {
      const view = await make(mode, language, source);
      dispatchPaste(view, clip);
      return view.state.doc.toString();
    };

    it.each([
      ["C#", "csharp", 'var a = "|";', 'say \\"hi\\" \\\\path\\\\new\\t$a {b}'],
      ["Swift", "swift", 'let a = "|"', 'say \\"hi\\" \\\\path\\\\new\\t$a {b}'],
    ])("%s escapes a paste and copies the text back: %s %s", async (mode, language, source, escaped) => {
      const view = await make(mode, language, source);
      dispatchPaste(view, text);
      expect(view.state.doc.toString()).toBe(source.replace("|", () => escaped));
      const anchor = source.indexOf("|");
      view.dispatch({ selection: { anchor, head: anchor + escaped.length } });
      expect(copiedText(view.state)).toBe(text);
    });

    it.each(['f("#", "|")', 'f("a /b", "|")', 'f(a / b, "|")', 'f(/* c */ "|")'])(
      "escapes a paste into a Swift string after %s",
      async (source) => {
        expect(await pasted("Swift", "swift", source, '"')).toBe(source.replace("|", () => '\\"'));
      },
    );

    it("writes control characters and line separators as escapes", async () => {
      const clip = "\0\x1b\x85\u2028";
      expect(await pasted("C#", "csharp", 'var a = "|";', clip)).toBe('var a = "\\u0000\\u001b\\u0085\\u2028";');
      expect(await pasted("Swift", "swift", 'let a = "|"', clip)).toBe('let a = "\\u{0}\\u{1b}\x85\u2028"');
    });

    it.each([
      ["C#", "csharp", 'var a = "«\\x41\\u0042\\U00000043\\0\\a\\e\\q»";', "ABC\0\x07\x1b\\q"],
      ["Swift", "swift", 'let a = "«\\u{41}\\0\\\'\\x41\\b»"', "A\0'\\x41\\b"],
    ])("%s reads only its own escapes on copy: %s %s", async (mode, language, source, expected) => {
      expect(copiedText((await make(mode, language, source)).state)).toBe(expected);
    });

    it.each([
      ["C#", "csharp", 'var a = @"|";'],
      ["C#", "csharp", 'var a = $"|";'],
      ["C#", "csharp", 'var a = """|""";'],
      ["C#", "csharp", 'var a = """\n"|"\n""";'],
      ["C#", "csharp", 'var a = """\n  "|"\n  """;'],
      ["C#", "csharp", 'var a = $"""\n  {b}"|"\n  """;'],
      ["C#", "csharp", '#line 1 "|"'],
      ["C#", "csharp", "var a = '|';"],
      ["C#", "csharp", '// "|"'],
      ["Swift", "swift", 'let a = #"|"#'],
      ["Swift", "swift", 'let a = """\n"|"\n"""'],
      ["Swift", "swift", 'let a = """\n  "|"\n  """'],
      ["Swift", "swift", 'let a = """\n  \\(b)"|"\n  """'],
      ["Swift", "swift", 'let a = "|\\(b)"'],
      ["Swift", "swift", '// "|"'],
      ["Swift", "swift", 'let a = #"say "hi" there "|" end"#'],
      ["Swift", "swift", 'let a = ##"say "hi" "|""##'],
      ["Swift", "swift", 'let r = /"|"/'],
      ["Swift", "swift", 'let r = /a"b"c"|"/'],
      ["Swift", "swift", 'f(#/"|"/#)'],
      ["Swift", "swift", 's.first{/"|"/}'],
    ])("%s leaves other literals and code alone: %s %s", async (mode, language, source) => {
      const view = await make(mode, language, source, { smartKeys: { reformatOnPaste: "none" } });
      dispatchPaste(view, '"\\');
      expect(view.state.doc.toString()).toBe(source.replace("|", () => '"\\'));
    });
  });

  describe("Ruby", () => {
    const pasted = async (source: string, clip: string, settings?: unknown) => {
      const view = await make("Ruby", "ruby", source, settings);
      dispatchPaste(view, clip);
      return view.state.doc.toString();
    };
    const copied = async (source: string) => copiedText((await make("Ruby", "ruby", source)).state);

    it.each([
      [
        'a = "|"',
        'say "it\'s" \\d\t#{b} #$c #@d #1 $e {f}\n',
        'say \\"it\'s\\" \\\\d\\t\\#{b} \\#$c \\#@d #1 $e {f}\\n',
      ],
      ["a = '|'", 'say "it\'s" \\d\t#{b} #$c', 'say "it\\\'s" \\\\d\t#{b} #$c'],
    ])("escapes a paste into %s and copies the text back", async (source, text, escaped) => {
      expect(await pasted(source, text)).toBe(source.replace("|", () => escaped));
      expect(await copied(source.replace("|", () => `«${escaped}»`))).toBe(text);
    });

    it.each(["none", "indentBlock", "indentEachLine", "reformatBlock"])(
      "keeps the line breaks of a paste into '…' and adds no indentation (reformat: %s)",
      async (reformatOnPaste) => {
        const settings = { smartKeys: { reformatOnPaste } };
        expect(await pasted("def a\n  b '|'\nend", "one\n  two\nit's", settings)).toBe(
          "def a\n  b 'one\n  two\nit\\'s'\nend",
        );
        expect(await pasted("def a\n  b '|'\nend", "one\ntwo", settings)).toBe("def a\n  b 'one\ntwo'\nend");
      },
    );

    it.each([
      ['a = "«\\a\\e\\s\\0\\101\\x4a\\u0042\\u{1F600}»"', "\x07\x1b \0AJB\u{1F600}"],
      ['a = "«\\xC3\\xA9\\303\\251»"', "éé"],
      ['a = "«\\q\\#{b}\\é\\😀»"', "q#{b}é😀"],
      ['a = "«\\cx\\C-x\\M-x\\xFF\\uD800\\u{41 42}»"', "\\cx\\C-x\\M-x\\xFF\\uD800\\u{41 42}"],
      ["a = '«\\n\\x41\\\"\\\\\\'»'", "\\n\\x41\\\"\\'"],
    ])("reads only the escapes of the literal on copy: %s", async (source, expected) => {
      expect(await copied(source)).toBe(expected);
    });

    it.each([
      ['a = "#|"', "{b}", 'a = "#\\{b}"'],
      ['a = "#|"', "@b", 'a = "#\\@b"'],
      ['a = "|{b}"', "#", 'a = "\\#{b}"'],
      ['a = "«c»$b"', "x#", 'a = "x\\#$b"'],
      ['a = "#| c"', "1 #", 'a = "#1 # c"'],
      ["a = '#|'", "{b}", "a = '#{b}'"],
    ])("starts no interpolation at the ends of a paste: %s + %s", async (source, clip, expected) => {
      expect(await pasted(source, clip)).toBe(expected);
    });

    it.each([
      'x = ok ? "|" : "b"',
      'x = ok ? "b" : "|"',
      'x = ok ?\n  "|" : "b"',
      'h = {"a":"|"}',
      'h = {"a":"b","c":"|"}',
      'h = {a:"|"}',
      '"|".b',
      'a = "#{b["|"]}"',
      'a = b / 2; c = "|"',
      'a = /\n  "b"\n/x\nc = "|"',
    ])("escapes a paste into %s", async (source) => {
      expect(await pasted(source, '"')).toBe(source.replace("|", () => '\\"'));
    });

    it.each([
      'a = "#{b} |"',
      'a = /\n  "|"\n/x',
      'a = %(\n<a>#@x"|"\n)',
      'a = "#{b}|"',
      "a = `|`",
      "a = :'|'",
      "a = %q(|)",
      'a = %q("|")',
      'a = %q(\n"|"\n)',
      'a = %q(\n  "|"\n)',
      'a = "\n|"',
      'a = <<~EOS\n"|"\nEOS',
      'a = <<~EOS\n  "|"\nEOS',
      'a = /"|"/',
      'a = "b""|"',
      "a = 'b\\|c'",
      '# "|"',
      '=begin\n b "|"\n=end',
      '__END__\n<a href="|">',
    ])("leaves other literals and code alone: %s", async (source) => {
      const settings = { smartKeys: { reformatOnPaste: "none" } };
      expect(await pasted(source, "\"'\\", settings)).toBe(source.replace("|", () => "\"'\\"));
    });
  });

  it("escapes Kotlin dollars and unescapes them on copy", async () => {
    const view = await make("Kotlin", "kotlin", 'val s = "|"');
    dispatchPaste(view, "$name ${call()}");
    expect(view.state.doc.toString()).toBe('val s = "\\$name \\${call()}"');
    view.dispatch({ selection: { anchor: 9, head: view.state.doc.length - 1 } });
    expect(copiedText(view.state)).toBe("$name ${call()}");
  });

  it.each([
    ["Java", "java", 'value = """\n|\n"""'],
    ["Kotlin", "kotlin", 'val s = """\n"|"\n"""'],
    ["Kotlin", "kotlin", 'val s = """|"""'],
    ["Kotlin", "kotlin", 'val s = "before |${name} after"'],
    ["Kotlin", "kotlin", 'val s = "before ${name} |after"'],
    ["JavaScript", "javascript", "value = `|`"],
    ["TypeScript", "typescript", "value = `hello |${name}`"],
    ["TSX", "typescriptreact", "value = `hello |${name}`"],
    ["Python", "python", 'value = r"|"'],
    ["Python", "python", 'value = f"|{name}"'],
    ["Python", "python", 'value = b"|"'],
    ["Python", "python", "value = '''|'''"],
    ["Python", "python", 'value = """\n"|"\n"""'],
    ["Rust", "rust", 'let s = r#"|"#;'],
    ["Rust", "rust", 'let s = r"|";'],
    ["Rust", "rust", 'let s = b"|";'],
    ["Go", "go", 's := `"|"`'],
    ["C++", "cpp", 's = R"("|\n")";'],
    ["Java", "java", "value = '|'"],
    ["Go", "go", "s := '|'"],
    ["JavaScript", "javascript", '// "|"'],
    ["Kotlin", "kotlin", '/* "|" */'],
    ["JavaScript", "javascript", 'value = "unfinished|'],
    ["JavaScript", "javascript", 'value = |"text"'],
    ["JavaScript", "javascript", 'value = "text"|'],
    ["JavaScript", "javascript", 'value = «"text»"'],
    ["JavaScript", "plaintext", 'value = "|"'],
  ])("%s leaves unsupported literals/code unchanged: %s %s", async (mode, language, source) => {
    const view = await make(mode, language, source, { smartKeys: { reformatOnPaste: "none" } });
    const before = view.state;
    const { from, to } = before.selection.main;
    const text = '"\\\n';
    dispatchPaste(view, text);
    expect(view.state.doc.toString()).toBe(before.sliceDoc(0, from) + text + before.sliceDoc(to));
  });

  it.each([
    ["JavaScript", "javascript", 'value = «"a\\nb"»'],
    ["JavaScript", "javascript", 'value = "«a\\nb" + "c»"'],
    ["JavaScript", "javascript", "value = `«a\\nb»`"],
    ["Kotlin", "kotlin", 'val s = """\n"«a\\nb»"\n"""'],
    ["Python", "python", 'value = r"«a\\nb»"'],
    ["Python", "python", 'value = f"«a\\nb»{name}"'],
    ["Rust", "rust", 'let s = r#"«a\\nb»"#;'],
    ["Go", "go", "s := `«a\\nb»`"],
  ])("%s preserves copied source outside one plain string: %s %s", async (mode, language, source) => {
    const view = await make(mode, language, source);
    const { from, to } = view.state.selection.main;
    expect(copiedText(view.state)).toBe(view.state.sliceDoc(from, to));
  });

  it("requires every caret to be inside a plain string", async () => {
    const view = await make("JavaScript", "javascript", 'value = "|"; other = |');
    dispatchPaste(view, '"');
    expect(view.state.doc.toString()).toBe('value = """; other = "');
  });

  it("escapes per-caret inserts with each literal's delimiter and maps all carets", async () => {
    const view = await make("JavaScript", "javascript", `a = "|"; b = '«old»'; c = "|";`);
    dispatchPaste(view, `one"\ntwo'\nthree\\`);
    expect(view.state.doc.toString()).toBe(`a = "one\\""; b = 'two\\''; c = "three\\\\";`);
    for (const range of view.state.selection.ranges) {
      expect(range.empty).toBe(true);
      expect(view.state.sliceDoc(range.head, range.head + 1)).toMatch(/["']/);
    }
  });

  it("copies multiple string selections as decoded fragments", async () => {
    const view = await make("JavaScript", "javascript", "a = \"«one\\n»\"; b = '«two\\t»'");
    expect(copiedText(view.state)).toBe("one\n\ntwo\t");
    view.dispatch({
      selection: EditorSelection.create([
        EditorSelection.range(5, 10),
        EditorSelection.range(18, view.state.doc.length),
      ]),
    });
    expect(copiedText(view.state)).toBe(
      view.state.selection.ranges.map((r) => view.state.sliceDoc(r.from, r.to)).join("\n"),
    );
  });

  it("replaces a substring and preserves the caret, undo and redo", async () => {
    const view = await make("JavaScript", "javascript", 'value = "before «old» after"');
    dispatchPaste(view, '😀"\tnext');
    expect(view.state.doc.toString()).toBe('value = "before 😀\\"\\tnext after"');
    expect(view.state.selection.main.head).toBe(view.state.doc.toString().indexOf(" after"));
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('value = "before old after"');
    expect(redo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('value = "before 😀\\"\\tnext after"');
  });

  it.each(['value = "a\\|nb"', 'value = "a«\\»nb"', 'value = "a\\u12|34b"'])(
    "preserves edits that split an existing escape: %s",
    async (source) => {
      const view = await make("JavaScript", "javascript", source);
      const before = view.state;
      const { from, to } = before.selection.main;
      dispatchPaste(view, '"');
      expect(view.state.doc.toString()).toBe(before.sliceDoc(0, from) + '"' + before.sliceDoc(to));
    },
  );

  it.each([
    ["Java", "java", "\\u4f60\\u597d\\141", "你好a"],
    ["Kotlin", "kotlin", "\\u4f60\\u597d", "你好"],
    ["JavaScript", "javascript", "\\u{1f600}\\x21", "😀!"],
    ["TSX", "typescriptreact", "\\u{1f600}\\x21", "😀!"],
    ["Python", "python", "\\U0001f600\\x21\\141", "😀!a"],
    ["Rust", "rust", "\\u{1f600}\\x21", "😀!"],
    ["Rust", "rust", "\\u{01_f6_00} \\u{0000041}", "😀 \\u{0000041}"],
    ["Go", "go", "\\U0001f600\\x21\\141", "😀!a"],
    ["JavaScript", "javascript", "\\u{bad_name}\\xZZ", "\\u{bad_name}\\xZZ"],
    ["Rust", "rust", "\\xFF\\u{d800}", "\\xFF\\u{d800}"],
  ])("%s decodes supported escapes and preserves invalid escapes", async (mode, language, text, expected) => {
    const view = await make(mode, language, `value = "«${text}»"`);
    expect(copiedText(view.state)).toBe(expected);
  });

  it.each([
    ["two-byte hex", "\\xC3\\xA9t\\xC3\\xA9", "été"],
    ["two-byte octal", "\\303\\251", "é"],
    ["hex and octal mixed", "\\xC3\\251", "é"],
    ["three and four bytes", "\\xE4\\xBD\\xA0\\xF0\\x9F\\x98\\x80", "你😀"],
    ["ASCII", "\\x21\\101", "!A"],
    ["a byte order mark", "\\xEF\\xBB\\xBFz", "\ufeffz"],
    ["a universal name between bytes", "\\xC3\\xA9\\u00e9\\xC3\\xA9", "ééé"],
    ["a lone lead byte", "\\xE9!", "\\xE9!"],
    ["a lone continuation byte", "\\xA9\\x21", "\\xA9!"],
    ["a sequence cut short", "\\xE4\\xBD\\x21", "\\xE4\\xBD!"],
    ["an overlong form", "\\xC0\\x80", "\\xC0\\x80"],
    ["a surrogate", "\\xED\\xA0\\x80", "\\xED\\xA0\\x80"],
    ["a universal name after a lead byte", "\\xC3\\u00a9", "\\xC3©"],
    ["an escaped backslash", "\\\\xC3\\\\xA9", "\\xC3\\xA9"],
  ])("C, C++ and Go read byte escapes as UTF-8: %s", async (_, text, expected) => {
    const copied = [
      ["C", "c"],
      ["C++", "cpp"],
      ["Go", "go"],
    ].map(async ([mode, language]) => {
      const view = await make(mode!, language!, `value = "«${text}»"`);
      return copiedText(view.state);
    });
    expect(await Promise.all(copied)).toEqual([expected, expected, expected]);
  });

  it.each([
    ["half of a character", "C", "c", 'value = "«\\xC3»\\xA9"', "\\xC3"],
    ["a C hex escape takes every digit", "C", "c", 'value = "«\\xC3\\xA9b»"', "\\xC3\\xA9b"],
    ["a C hex escape larger than a byte", "C", "c", 'value = "«\\x1F600»"', "\\x1F600"],
    ["a Go octal escape larger than a byte", "Go", "go", 'value = "«\\400\\x5c»"', "\\400\\"],
    ["a Go hex escape takes two digits", "Go", "go", 'value = "«\\xC3\\xA9b»"', "éb"],
    ["a part of a wide C++ string", "C++", "cpp", 'value = L"a" "«\\xE9\\x20AC»";', "é€"],
    ["a part before a wide raw one", "C++", "cpp", 'value = "«\\xE9»" uR"(a)";', "é"],
    ["a part of a u8 string", "C++", "cpp", 'value = u8"a" "«\\xC3\\xA9»";', "é"],
    ["a part of a plain C string", "C", "c", 'value = "a" "«\\xC3\\xA9»";', "é"],
    ["Python escapes are code points", "Python", "python", 'value = "«\\xC3\\xA9»"', "Ã©"],
    ["JavaScript escapes are code points", "JavaScript", "javascript", 'value = "«\\xC3\\xA9»"', "Ã©"],
    ["Java octal escapes are code points", "Java", "java", 'value = "«\\303\\251»"', "Ã©"],
  ])("copies byte escapes: %s", async (_, mode, language, source, expected) => {
    const view = await make(mode, language, source);
    expect(copiedText(view.state)).toBe(expected);
  });

  it("handles native paste, copy, cut and rich copy consistently", async () => {
    const view = await make("JavaScript", "javascript", 'value = "|"');
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => 'say "hi"\tnext', files: [] } });
    view.focus();
    view.contentDOM.dispatchEvent(paste);
    expect(view.state.doc.toString()).toBe('value = "say \\"hi\\"\\tnext"');
    view.dispatch({ selection: { anchor: 9, head: view.state.doc.length - 1 } });
    for (const type of ["copy", "cut"]) {
      const data = new Map<string, string>();
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: {
          clearData: () => data.clear(),
          setData: (format: string, text: string) => data.set(format, text),
        },
      });
      view.contentDOM.dispatchEvent(event);
      expect(data.get("text/plain")).toBe('say "hi"\tnext');
      expect(data.has("text/html")).toBe(false);
    }
    expect(view.state.doc.toString()).toBe('value = ""');
  });

  it.each([
    ["C", "c", String.raw`"\x1b|"`, "abc", String.raw`"\x1b" "abc"`],
    ["C++", "cpp", String.raw`"\x1b«old»[0m"`, "Fg", String.raw`"\x1b" "Fg[0m"`],
    ["C", "c", String.raw`"\0|"`, "12", String.raw`"\00012"`],
    ["C", "c", String.raw`"\12|"`, "7", String.raw`"\0127"`],
    ["C#", "csharp", String.raw`"\x1|"`, "abc", String.raw`"\x0001abc"`],
    ["C#", "csharp", String.raw`"\x01b|"`, "f", String.raw`"\x001bf"`],
    ["Python", "python", String.raw`"\0|"`, "12", String.raw`"\00012"`],
    ["Java", "java", String.raw`"\0|"`, "12", String.raw`"\00012"`],
    ["Java", "java", String.raw`"\4|"`, "1", String.raw`"\0041"`],
    ["Ruby", "ruby", String.raw`"\x1|"`, "b", String.raw`"\x01b"`],
    ["Ruby", "ruby", String.raw`"\0|"`, "12", String.raw`"\00012"`],
    ["JavaScript", "javascript", String.raw`"\0|"`, "12", String.raw`"\x0012"`],
    ["TypeScript", "typescript", String.raw`"\0|"`, "9", String.raw`"\x009"`],
    ["Rust", "rust", '"a \\\n   |b"', "  c ", '"a \\\n   \\x20 c b"'],
  ])("%s: %s, %s keeps the escape before a paste apart from it", async (mode, language, source, text, expected) => {
    const view = await make(mode, language, `v = ${source};`);
    dispatchPaste(view, text);
    expect(view.state.doc.toString()).toBe(`v = ${expected};`);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(`v = ${source.replace(/[|«»]/g, "")};`);
  });

  it.each([
    ["C", "c", String.raw`"\x1b|"`, "[0m"],
    ["C", "c", String.raw`"\0|"`, "8"],
    ["C", "c", String.raw`"\033|"`, "1"],
    ["C", "c", String.raw`"\\x1b|"`, "abc"],
    ["C", "c", String.raw`"\x1b |"`, "abc"],
    ["C#", "csharp", String.raw`"\x001b|"`, "abc"],
    ["C#", "csharp", String.raw`"\0|"`, "12"],
    ["Python", "python", String.raw`"\x1b|"`, "abc"],
    ["Java", "java", String.raw`"\47|"`, "1"],
    ["Ruby", "ruby", String.raw`"\x1b|"`, "abc"],
    ["Ruby", "ruby", String.raw`'\0|'`, "12"],
    ["JavaScript", "javascript", String.raw`"\0|"`, "abc"],
    ["Go", "go", String.raw`"\x1b|"`, "abc"],
    ["Rust", "rust", String.raw`"\0|"`, "12"],
    ["Rust", "rust", '"a \\\n   |b"', "\u00a0c"],
    ["C", "c", String.raw`"\x|"`, "1b"],
    ["C#", "csharp", String.raw`"\x|"`, "1b"],
    ["Ruby", "ruby", String.raw`"\x|"`, "1b"],
    ["Swift", "swift", String.raw`"\0|"`, "12"],
  ])("%s: %s, %s leaves an escape that a paste doesn't continue", async (mode, language, source, text) => {
    const view = await make(mode, language, `v = ${source};`);
    dispatchPaste(view, text);
    expect(view.state.doc.toString()).toBe(`v = ${source.replace("|", text)};`);
  });

  it.each([
    [String.raw`#include "lib\x64|"`, "bit.h"],
    [String.raw`#include "v\1|"`, "2"],
  ])("leaves the path in %s alone", async (source, text) => {
    const view = await make("C++", "cpp", `${source}\nint x;\n`);
    dispatchPaste(view, text);
    expect(view.state.doc.line(1).text).toBe(source.replace("|", text));
  });

  it("ends the escapes at several carets and leaves the carets after the paste", async () => {
    const view = await make("Python", "python", String.raw`v = ["\0|", "|", "\1|\2|"]`);
    dispatchPaste(view, "7");
    let marked = view.state.doc.toString();
    for (const { head } of view.state.selection.ranges.toReversed())
      marked = `${marked.slice(0, head)}|${marked.slice(head)}`;
    expect(marked).toBe(String.raw`v = ["\0007|", "7|", "\0017|\0027|"]`);
  });

  describe("SQL", () => {
    const sql = async (marked: string, backslashes?: boolean) => {
      const view = await make("SQL", "sql", marked);
      if (backslashes)
        view.dispatch({ effects: StateEffect.appendConfig.of(sqlBackslashEscapes.of(() => backslashes)) });
      ensureSyntaxTree(view.state, view.state.doc.length, 1000);
      return view;
    };
    const pasted = async (marked: string, text: string, backslashes?: boolean) => {
      const view = await sql(marked, backslashes);
      dispatchPaste(view, text);
      return view.state.doc.toString();
    };

    it("doubles the quotes of a paste into a string", async () => {
      expect(await pasted("insert into t (id, content) values (1, '|');", "select 1 where x = '111'")).toBe(
        "insert into t (id, content) values (1, 'select 1 where x = ''111''');",
      );
      expect(await pasted("select 'it''s |', 'b'", "'a'")).toBe("select 'it''s ''a''', 'b'");
      expect(await pasted("select N'«old»'", "'a'")).toBe("select N'''a'''");
      expect(await pasted("select '|'", "a\\b\n  'c'")).toBe("select 'a\\b\n  ''c'''");
    });

    it("doubles backslashes only in a dialect that reads them", async () => {
      expect(await pasted("select '|'", "\\'")).toBe("select '\\'''");
      expect(await pasted("select '|'", "\\'", true)).toBe("select '\\\\'''");
    });

    it("leaves other places alone", async () => {
      expect(await pasted("select |", "'a'")).toBe("select 'a'");
      expect(await pasted('select "|"', "'a'")).toBe(`select "'a'"`);
      expect(await pasted("select 'a'|'b'", "'c'")).toBe("select 'a''c''b'");
      expect(await pasted("select E'|'", "'c'")).toBe("select E''c''");
      expect(await pasted("-- it's |", "'c'")).toBe("-- it's 'c'");
    });

    it("copies the value of a selected part", async () => {
      const copied = async (marked: string, backslashes?: boolean) =>
        copiedText((await sql(marked, backslashes)).state);
      expect(await copied("select '«it''s \\n»'")).toBe("it's \\n");
      expect(await copied("select '«it''s \\n\\\\»'", true)).toBe("it's \n\\");
      expect(await copied("select «'it''s'»")).toBe("'it''s'");
    });
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { history, undo } from "@codemirror/commands";
import { ensureSyntaxTree, indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { javaWithInjections } from "@/editor/core/cm/javaInjections";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";

const views: EditorView[] = [];

await ensureLanguageSemantics("java");

afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** A Java editor with the caret at `|`, or the text between two of them selected. */
function editor(marked: string, { readOnly = false, unit = "    ", crlf = false } = {}): EditorView {
  const [before, selected, after] = marked.split("|") as [string, string, string?];
  const ctx: EditorDocContext = { doc: 3, path: "/p/A.java", language: "java", uiMode: "java", readOnly };
  const state = EditorState.create({
    doc: before + selected + (after ?? ""),
    selection: { anchor: before.length, head: before.length + (after === undefined ? 0 : selected.length) },
    extensions: [
      lspDoc.of(ctx),
      javaWithInjections(),
      history(),
      indentUnit.of(unit),
      crlf ? EditorState.lineSeparator.of("\r\n") : [],
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

const intention = (view: EditorView) =>
  languageSemantics("java")!.intentions!(view).find((i) => i.id === "java.textBlockToString");

/** The initializer of a field after running the intention in it, or null when it isn't offered. */
const initializer = (value: string) => {
  const [before, after] = ["class A {\n    Object o = ", ";\n}"];
  const view = editor(before + value + after);
  const found = intention(view);
  if (!found) return null;
  void found.run();
  const doc = view.state.doc.toString();
  expect(doc.startsWith(before) && doc.endsWith(after), doc).toBe(true);
  return doc.slice(before.length, -after.length);
};

const NEXT = " +\n            ";

describe("Replace with regular string literal", () => {
  it("writes a literal per line and undoes in one step", () => {
    const source = 'class A {\n    String s = """\n        <a>|\n          <b/>\n        </a>\n        """;\n}';
    const view = editor(source);
    const found = intention(view)!;
    expect(found.label).toBe("Replace with regular string literal");
    void found.run();
    expect(view.state.doc.toString()).toBe(`class A {\n    String s = "<a>\\n"${NEXT}"  <b/>\\n"${NEXT}"</a>\\n";\n}`);
    undo(view);
    expect(view.state.doc.toString()).toBe(source.replace("|", ""));
  });

  it("writes one literal for a single line, with and without a line break at the end", () => {
    expect(initializer('"""\n    a|\n    """')).toBe('"a\\n"');
    expect(initializer('"""\n    a|"""')).toBe('"a"');
    expect(initializer('"""\n    |"""')).toBe('""');
  });

  it("keeps blank lines and the indentation the closing delimiter leaves", () => {
    expect(initializer('"""\n    a|\n\n      b\n  """')).toBe(`"  a\\n"${NEXT}"\\n"${NEXT}"    b\\n"`);
  });

  it("drops trailing spaces, also ideographic ones, but not no-break spaces", () => {
    expect(initializer('"""\n    a|  \t\n    b\u3000\n    c\u00a0"""')).toBe(`"a\\n"${NEXT}"b\\n"${NEXT}"c\u00a0"`);
  });

  it("escapes quotes and keeps the escapes there are", () => {
    expect(initializer('"""\n    {"k|": "\\"\\t\\\\"}\\s\n    """')).toBe('"{\\"k\\": \\"\\"\\t\\\\\\"}\\s\\n"');
  });

  it("joins lines that end with a backslash, not with an escaped one", () => {
    expect(initializer('"""\n    one| \\\n    two\n    """')).toBe('"one two\\n"');
    expect(initializer('"""\n    one|\\\\\n    two\\\n    """')).toBe(`"one\\\\\\n"${NEXT}"two"`);
  });

  it("adds parentheses only where a concatenation needs them", () => {
    expect(initializer('"""\n    a|\n    b""".formatted(1)')).toBe(`("a\\n"${NEXT}"b").formatted(1)`);
    expect(initializer('(Object) """\n    a|\n    b"""')).toBe(`(Object) ("a\\n"${NEXT}"b")`);
    expect(initializer('"""\n    a|""".formatted(1)')).toBe('"a".formatted(1)');
    expect(initializer('f("""\n    a|\n    b""")')).toBe(`f("a\\n"${NEXT}"b")`);
  });

  it("keeps the indent of a text block that starts its line, and the line separator", () => {
    const view = editor('f(\r\n\t"""\r\n\ta|\r\n\tb""");', { unit: "\t", crlf: true });
    void intention(view)!.run();
    expect(view.state.sliceDoc()).toBe('f(\r\n\t"a\\n" +\r\n\t"b");');
  });

  it("works in a text block with an embedded language", () => {
    const query = (text: string) =>
      `import org.springframework.data.jpa.repository.Query;\ninterface R {\n    @Query(${text})\n    User f();\n}`;
    const view = editor(query('"""\n        select u from Us|er u\n        where u.id = 1"""'));
    void intention(view)!.run();
    expect(view.state.doc.toString()).toBe(query(`"select u from User u\\n"${NEXT}"where u.id = 1"`));
  });

  it("is not offered where the text can't be carried over", () => {
    // Java reads these before it splits the code into tokens: `\u0022` would end the string.
    expect(initializer('"""\n    a|\\u0022"""')).toBeNull();
    expect(initializer('"""\n    a|\\uu005cn"""')).toBeNull();
    // `\1` and `2` would become `\12`.
    expect(initializer('"""\n    a|\\1\\\n    2"""')).toBeNull();
    expect(initializer('"""\n    a|\\1\\\n    \\\n    2"""')).toBeNull();
    expect(initializer('"""\n    a|\\1\\\n    \\u0032"""')).toBeNull();
    // A trailing space written as an escape is dropped too.
    expect(initializer('"""\n    a|\\u3000"""')).toBeNull();
    expect(initializer('"""\n    a|\\u00e9\\u2026"""')).toBe('"a\\u00e9\\u2026"');
  });

  it("is not offered in or after a text block with an escaped delimiter", () => {
    expect(initializer('"""\n    a| \\""" b\n    """')).toBeNull();
    expect(initializer('"""\n    a \\""" b|\n    """')).toBeNull();
    expect(initializer('"""\n    a \\"""\n    b|\n    \\""" c\n    """')).toBeNull();
  });

  it("leaves strings, comments, string templates and unclosed text blocks alone", () => {
    expect(initializer('"a|"')).toBeNull();
    expect(initializer('1 /* """\n    a|\n    """ */')).toBeNull();
    expect(initializer('STR."""\n    a|\n    """')).toBeNull();
    expect(intention(editor('class A {\n    String s = """\n    a|\n'))).toBeUndefined();
  });

  it("is not offered for a selection or in a read-only editor", () => {
    expect(intention(editor('String s = """\n    |a|\n    """;'))).toBeUndefined();
    expect(intention(editor('String s = """\n    a|\n    """;', { readOnly: true }))).toBeUndefined();
  });

  it("does nothing when the text block is gone by the time it runs", () => {
    const view = editor('String s = """\n    a|\n    """;');
    const found = intention(view)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "int n = 1;" } });
    void found.run();
    expect(view.state.doc.toString()).toBe("int n = 1;");
  });
});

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
  languageSemantics("java")!.intentions!(view).find((i) => i.id === "java.breakString");

/** The text after running the intention with the caret marked, or null when it isn't offered. */
function broken(marked: string, options?: Parameters<typeof editor>[1]): string | null {
  const view = editor(marked, options);
  const found = intention(view);
  if (!found) return null;
  void found.run();
  const { doc, selection } = view.state;
  return `${doc.sliceString(0, selection.main.head)}|${doc.sliceString(selection.main.head)}`;
}

/** The same for the initializer of a field, without the caret. */
const initializer = (value: string) => {
  const [before, after] = ["class A {\n    Object o = ", ";\n}"];
  const doc = broken(before + value + after)?.replace("|", "");
  if (doc === undefined) return null;
  expect(doc.startsWith(before) && doc.endsWith(after), doc).toBe(true);
  return doc.slice(before.length, -after.length);
};

describe("Break string on '\\n'", () => {
  it("puts each line of the text in its own literal and undoes in one step", () => {
    const source = 'class A {\n    String s = "one|\\ntwo\\nthree";\n}';
    expect(broken(source)).toBe(
      'class A {\n    String s = "one|\\n" +\n            "two\\n" +\n            "three";\n}',
    );
    const view = editor(source);
    void intention(view)!.run();
    undo(view);
    expect(view.state.doc.toString()).toBe(source.replace("|", ""));
  });

  it("keeps a trailing \\n in the last literal", () => {
    expect(initializer('"o|ne\\ntwo\\n"')).toBe('"one\\n" +\n            "two\\n"');
    expect(initializer('"\\n|\\n"')).toBe('"\\n" +\n            "\\n"');
  });

  it("is not offered without a \\n before the end of the text", () => {
    expect(initializer('"o|ne\\n"')).toBeNull();
    expect(initializer('"one| two"')).toBeNull();
    expect(initializer('"|"')).toBeNull();
  });

  it("tells a line break from an escaped backslash before an n", () => {
    expect(initializer('"C:\\\\n|ew\\\\name"')).toBeNull();
    expect(initializer('"a\\\\\\nb|"')).toBe('"a\\\\\\n" +\n            "b"');
    expect(initializer('"a\\r\\n\\"b|\\""')).toBe('"a\\r\\n" +\n            "\\"b\\""');
  });

  it("works with the caret at either end of the literal, and not next to it", () => {
    expect(initializer('|"a\\nb"')).toBe('"a\\n" +\n            "b"');
    expect(initializer('"a\\nb"|')).toBe('"a\\n" +\n            "b"');
    expect(initializer('x +| "a\\nb"')).toBeNull();
  });

  it("adds parentheses where the literal is not a whole operand of +", () => {
    expect(initializer('"a|\\nb".length()')).toBe('("a\\n" +\n            "b").length()');
    expect(initializer('(Object) "a|\\nb"')).toBe('(Object) ("a\\n" +\n            "b")');
    expect(initializer('"a|\\nb"::length')).toBe('("a\\n" +\n            "b")::length');
    expect(initializer('f(1, "a|\\nb")')).toBe('f(1, "a\\n" +\n            "b")');
    expect(initializer('x + "a|\\nb" + y')).toBe('x + "a\\n" +\n            "b" + y');
    expect(initializer('x == "a|\\nb"')).toBe('x == "a\\n" +\n            "b"');
  });

  it("keeps the indentation of a literal that starts its line", () => {
    expect(initializer('"x" +\n            "a|\\nb"')).toBe('"x" +\n            "a\\n" +\n            "b"');
    expect(initializer('x\n        + "a|\\nb"')).toBe('x\n        + "a\\n" +\n        "b"');
  });

  it("uses the editor's indent and line separator", () => {
    expect(broken('\tString s = "a|\\nb";', { unit: "\t" })).toBe('\tString s = "a|\\n" +\n\t\t\t"b";');
    const view = editor('String s = "a|\\nb";', { crlf: true });
    void intention(view)!.run();
    expect(view.state.sliceDoc()).toBe('String s = "a\\n" +\r\n        "b";');
  });

  it("leaves text blocks, characters, comments and string templates alone", () => {
    expect(initializer('"""\n        a|\\nb"""')).toBeNull();
    expect(initializer("'|\\n'")).toBeNull();
    expect(initializer('1 /* "a|\\nb" */')).toBeNull();
    expect(initializer('STR."a|\\nb"')).toBeNull();
  });

  it("is not offered for quotes in a text block after an escaped delimiter", () => {
    const block = '"""\n        say \\"""hi\\""" to\n        {"k": "a|\\nb"}\n        """';
    expect(initializer(block)).toBeNull();
  });

  it("works anywhere in a string with an embedded language", () => {
    const query = (text: string) =>
      `import org.springframework.data.jpa.repository.Query;\ninterface R {\n    @Query(${text})\n    User f();\n}`;
    const split = query('"select u from User u\\n" +\n            "where u.id = 1"');
    for (const marked of ["select u from Us|er u\\nwhere u.id = 1", "select u from User u\\nwh|ere u.id = 1"])
      expect(broken(query(`"${marked}"`))?.replace("|", "")).toBe(split);
  });

  it("is not offered for a selection or in a read-only editor", () => {
    expect(intention(editor('String s = "|a|\\nb";'))).toBeUndefined();
    expect(broken('String s = "a|\\nb";', { readOnly: true })).toBeNull();
  });

  it("does nothing when the literal is gone by the time it runs", () => {
    const view = editor('String s = "a|\\nb";');
    const found = intention(view)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "int n = 1;" } });
    void found.run();
    expect(view.state.doc.toString()).toBe("int n = 1;");
  });
});

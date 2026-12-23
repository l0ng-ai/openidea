import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { goGenerateEntries, insertTypeFromJson, openTypeFromJson, useTypeFromJson } from "./generateFromJson";

const TYPE = 'type T struct {\n\tA int `json:"a"`\n}';

/** An editor on `source`, `|` marking the caret or both ends of the selection. */
function editor(source: string, readOnly = false) {
  const [before, selected, after] = source.split("|");
  const from = before!.length;
  return new EditorView({
    state: EditorState.create({
      doc: before! + selected! + (after ?? ""),
      selection: after === undefined ? { anchor: from } : { anchor: from, head: from + selected!.length },
      extensions: EditorState.readOnly.of(readOnly),
    }),
  });
}

function insert(source: string) {
  const view = editor(source);
  expect(insertTypeFromJson(view, '{"a": 1}', "T")).toBe(true);
  const text = view.state.doc.toString();
  expect(text.slice(0, view.state.selection.main.head)).toMatch(/\}$/);
  return text.replace(TYPE, "<T>").replace(TYPE.replaceAll("\n", "\n\t"), "<T>");
}

afterEach(() => useTypeFromJson.setState({ request: null }));

describe("insertTypeFromJson", () => {
  it("writes the type after the declaration at the caret", () => {
    expect(insert("package a\n\nfunc f() {\n\tg(|)\n}\n\nfunc g() {}\n")).toBe(
      "package a\n\nfunc f() {\n\tg()\n}\n\n<T>\n\nfunc g() {}\n",
    );
    expect(insert("package a\n\nfunc f() {|}\nfunc g() {}\n")).toBe("package a\n\nfunc f() {}\n\n<T>\n\nfunc g() {}\n");
  });

  it("uses the blank line at the caret", () => {
    expect(insert("package a\n\n|\n\nvar x = 1\n")).toBe("package a\n\n<T>\n\nvar x = 1\n");
    expect(insert("package a\n\n|")).toBe("package a\n\n<T>\n");
    expect(insert("|")).toBe("<T>\n");
  });

  it("stays below the package clause and the imports", () => {
    expect(insert('|// Doc\npackage a\n\nimport "x"\nimport (\n\t"y"\n)\n\nvar x = 1\n')).toBe(
      '// Doc\npackage a\n\nimport "x"\nimport (\n\t"y"\n)\n\n<T>\n\nvar x = 1\n',
    );
    expect(insert('package a|\n\nimport "x"')).toBe('package a\n\nimport "x"\n\n<T>\n');
    expect(insert("pack|age a")).toBe("package a\n\n<T>\n");
  });

  it("is not misled by brackets in strings, runes and comments", () => {
    const body = '\ta := `\n}\n{`\n\tb := \'{\'\n\tc := "{\\"" // {\n\t/* {\n\n*/';
    expect(insert(`package a\n\nfunc f() {|\n${body}\n}\n\nvar x = 1\n`)).toBe(
      `package a\n\nfunc f() {\n${body}\n}\n\n<T>\n\nvar x = 1\n`,
    );
  });

  it("keeps a doc comment with its declaration and an expression in one piece", () => {
    expect(insert("package a\n\n// f| does\n// it.\nfunc f() {}\n")).toBe(
      "package a\n\n// f does\n// it.\nfunc f() {}\n\n<T>\n",
    );
    expect(insert("package a\n\nvar x| = 1 +\n\t2 // two\n")).toBe("package a\n\nvar x = 1 +\n\t2 // two\n\n<T>\n");
  });

  it("replaces JSON pasted into the code and selected", () => {
    expect(insert('package a\n\n|{"a": 1}\n|')).toBe("package a\n\n<T>\n");
    expect(insert('package a\n\nfunc f() {\n\t|{\n\t\t"a": 1\n\t}|\n}\n')).toBe("package a\n\nfunc f() {\n\t<T>\n}\n");
  });

  it("moves the type below the imports when the selected JSON is above them", () => {
    expect(insert('package a\n\n|{"a": 1}|\n\nimport "x"\n\nvar x = 1\n')).toBe(
      'package a\n\nimport "x"\n\n<T>\n\nvar x = 1\n',
    );
    expect(insert('|{"a": 1}|\npackage a')).toBe("package a\n\n<T>\n");
  });

  it("leaves selected JSON that is part of the code alone", () => {
    expect(insert('package a\n\nvar x = map[string]int|{"a": 1}|\n')).toBe(
      'package a\n\nvar x = map[string]int{"a": 1}\n\n<T>\n',
    );
    expect(insert('package a\n\nvar x = `\n|{"a": 1}|\n`\n')).toBe('package a\n\nvar x = `\n{"a": 1}\n`\n\n<T>\n');
  });

  it("changes nothing for a bare value or invalid JSON", () => {
    const view = editor("package a|");
    expect(insertTypeFromJson(view, "1", "T")).toBe(false);
    expect(() => insertTypeFromJson(view, "{", "T")).toThrow(SyntaxError);
    expect(view.state.doc.toString()).toBe("package a");
  });
});

describe("Generate › Type from JSON…", () => {
  it("opens with the selected JSON", () => {
    openTypeFromJson(editor('x := `| {"a": 1}\n|`'));
    expect(useTypeFromJson.getState().request?.json).toBe('{"a": 1}');
    openTypeFromJson(editor("x := |{a}|"));
    expect(useTypeFromJson.getState().request?.json).toBe("");
  });

  it("is not offered in a read-only file", () => {
    expect(goGenerateEntries(editor("package a|"))).toHaveLength(1);
    expect(goGenerateEntries(editor("package a|", true))).toEqual([]);
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { history, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureLanguageSemantics, languageSemantics } from "../languages";

const views: EditorView[] = [];

await ensureLanguageSemantics("toml");

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** The editor with the caret at `^`, and the intentions there. */
function open(marked: string, readOnly = false) {
  const view = new EditorView({
    state: EditorState.create({
      doc: marked.replace("^", ""),
      selection: { anchor: marked.indexOf("^") },
      extensions: [history(), EditorState.readOnly.of(readOnly)],
    }),
  });
  views.push(view);
  return { view, intentions: languageSemantics("toml")!.intentions!(view) };
}

const offered = (marked: string, readOnly = false) => open(marked, readOnly).intentions.map((i) => i.label);

/** The text after the intention, with the caret as `^`. */
function expand(marked: string): string {
  const { view, intentions } = open(marked);
  expect(intentions.map((i) => i.label)).toEqual(["Expand into separate table"]);
  void intentions[0]!.run();
  const { head } = view.state.selection.main;
  const text = view.state.doc.toString();
  return `${text.slice(0, head)}^${text.slice(head)}`;
}

describe("TOML Expand into separate table", () => {
  it("expands an entry above the first header", () => {
    expect(expand('owner = { name = "Ann", ^age = 3 }\n')).toBe('[owner]\nname = "Ann"\nage = 3^\n');
  });

  it("puts the name of the section before the key", () => {
    expect(expand("[project]\n^license = { text = 'MIT' }\n")).toBe("[project]\n\n[project.license]\ntext = 'MIT'^\n");
    expect(expand("[ a . 'b.c' ]\nx.\"y\" = {z = 1}^\n")).toBe("[ a . 'b.c' ]\n\n[a . 'b.c'.x.\"y\"]\nz = 1^\n");
  });

  it("expands in the last element of an array of tables", () => {
    expect(expand("[[bin]]\nn = 1\n[[bin]]\nn = 2\n^o = { x = 1 }\n[[bin]]\nn = 3\n")).toBe(
      "[[bin]]\nn = 1\n[[bin]]\nn = 2\n\n[bin.o]\nx = 1^\n\n[[bin]]\nn = 3\n",
    );
  });

  it("keeps the keys below in their section", () => {
    expect(expand("a = 1\n^b = { x = 1 }\nc = 2\nd = 3\n\n[next]\ny = 1\n")).toBe(
      "a = 1\nc = 2\nd = 3\n\n[b]\nx = 1^\n\n[next]\ny = 1\n",
    );
    expect(expand("[t]\n^b = { x = 1 }\nc = 2\n[next]")).toBe("[t]\nc = 2\n\n[t.b]\nx = 1^\n\n[next]");
    expect(expand("^b = { x = 1 }\nc = 2")).toBe("c = 2\n\n[b]\nx = 1^");
  });

  it("leaves one blank line where the entry stood between two", () => {
    expect(expand("a = 1\n\n^b = { x = 1 }\n\nc = 2\n")).toBe("a = 1\n\nc = 2\n\n[b]\nx = 1^\n");
  });

  it("moves the comments of the entry", () => {
    expect(expand("a = 1\n# about b\n# more\n^b = { x = 1 } # note\nc = 2\n")).toBe(
      "a = 1\nc = 2\n\n# about b\n# more\n[b] # note\nx = 1^\n",
    );
    expect(expand("a = 1\n# about b\n^b = { x = 1 }\n")).toBe("a = 1\n# about b\n[b]\nx = 1^\n");
  });

  it("leaves the comments of others", () => {
    expect(expand("# the file\n^b = { x = 1 }\nc = 2\n")).toBe("# the file\nc = 2\n\n[b]\nx = 1^\n");
    expect(expand("^b = { x = 1 }\nc = 2\n# d = 3\n\n# next\n[next]\n")).toBe(
      "c = 2\n# d = 3\n\n[b]\nx = 1^\n\n# next\n[next]\n",
    );
    expect(expand("^b = { x = 1 }\nc = 2\n# next\n[next]\n")).toBe("c = 2\n\n[b]\nx = 1^\n\n# next\n[next]\n");
    expect(expand('a = """\n# text"""\n^b = { x = 1 }\nc = 2\n')).toBe('a = """\n# text"""\nc = 2\n\n[b]\nx = 1^\n');
  });

  it("leaves a key commented out below the entry in its section", () => {
    expect(expand("[t]\n# about a\n^a = { x = 1 }\n# c = 3\n\n[n]\n")).toBe(
      "[t]\n# c = 3\n\n# about a\n[t.a]\nx = 1^\n\n[n]\n",
    );
    expect(expand("[t]\n^a = { x = 1 }\n# next\n[n]\n")).toBe("[t]\n\n[t.a]\nx = 1^\n\n# next\n[n]\n");
  });

  it("reads past a line separator in a comment", () => {
    expect(expand("# a\u2028b\n\n^a = { x = 1 } # c\u2028d")).toBe("# a\u2028b\n\n[a] # c\u2028d\nx = 1^");
  });

  it("keeps the values as they are written", () => {
    const values = `d = 1979-05-27 07:32:00, s = "a, } # \\" b", l = '\\', m = """x\n"y" }""", n = { o.p = [1, {q = 2}] }`;
    expect(expand(`^t = { ${values} }`)).toBe(
      `[t]\nd = 1979-05-27 07:32:00\ns = "a, } # \\" b"\nl = '\\'\nm = """x\n"y" }"""\nn = { o.p = [1, {q = 2}] }^`,
    );
  });

  it("expands the entry of the section from a table nested in it", () => {
    expect(expand("a = { b = { c^ = 1 } }")).toBe("[a]\nb = { c = 1 }^");
  });

  it("expands an empty table and one on several lines", () => {
    expect(expand("^a = {}")).toBe("[a]^");
    expect(expand("a = {\n  x = 1,\n  ^y = 2,\n}\nb = 1\n")).toBe("b = 1\n\n[a]\nx = 1\ny = 2^\n");
  });

  it("keeps the indentation of the section", () => {
    expect(expand("  [t]\n    ^a = { x = 1, y = 2 }\n")).toBe("  [t]\n\n  [t.a]\n    x = 1\n    y = 2^\n");
  });

  it("is one step to undo", () => {
    const { view, intentions } = open("^b = { x = 1 }\nc = 2\n");
    void intentions[0]!.run();
    undo(view);
    expect(view.state.doc.toString()).toBe("b = { x = 1 }\nc = 2\n");
  });

  it("is not offered elsewhere", () => {
    for (const text of [
      "^a = 1",
      "a = [{ ^x = 1 }]",
      "a = { x = 1 } # no^te",
      "  ^  a = { x = 1 }",
      "[^t]\na = { x = 1 }",
      "# ^a = { x = 1 }",
      's = """\n^a = { x = 1 }\n"""',
      "l = [\n  { ^x = 1 },\n]",
      "^",
    ])
      expect(offered(text), text).toEqual([]);
  });

  it("is not offered where a comment would be lost or the text can't be read", () => {
    for (const text of [
      "a = {\n  ^x = 1, # note\n}",
      "a = { ^x = }",
      "a = { ^x = 1",
      "a = { ^x = 1 } b = 2",
      'b = "open\n^a = { x = 1 }',
      "^a = { x = 1 }\nb = [1,\n",
    ])
      expect(offered(text), text).toEqual([]);
  });

  it("is not offered in a read-only editor", () => {
    expect(offered("^a = { x = 1 }", true)).toEqual([]);
  });
});

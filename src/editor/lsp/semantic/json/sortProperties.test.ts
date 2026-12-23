import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";

const ctx: EditorDocContext = { doc: 3, path: "/p/a.json", language: "json", uiMode: "JSON", readOnly: false };
const views: EditorView[] = [];

await ensureLanguageSemantics("json");

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** `marked` with the caret at `|`, or the text between two of them selected. */
function mount(marked: string, context: EditorDocContext = ctx) {
  const [before, selected, after] = marked.split("|") as [string, string, string?];
  const state = EditorState.create({
    doc: before + selected + (after ?? ""),
    selection: { anchor: before.length, head: before.length + (after === undefined ? 0 : selected.length) },
    extensions: [lspDoc.of(context)],
  });
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

const intentions = (view: EditorView, language = "json") => languageSemantics(language)?.intentions?.(view) ?? [];

/** The text after sorting, or null when the intention is not offered. */
function sort(marked: string): string | null {
  const view = mount(marked);
  const [intention, ...others] = intentions(view);
  expect(others).toEqual([]);
  if (!intention) return null;
  expect(intention.label).toBe("Sort properties alphabetically");
  void intention.run();
  return view.state.doc.toString();
}

describe("JSON Sort properties alphabetically", () => {
  it("sorts the object at the caret and leaves the objects around and inside it", () => {
    expect(sort('{\n  "z": {\n    "d": { "y": 1, "x": 2 },\n    |"c": [1, 2]\n  },\n  "a": 1\n}\n')).toBe(
      '{\n  "z": {\n    "c": [1, 2],\n    "d": { "y": 1, "x": 2 }\n  },\n  "a": 1\n}\n',
    );
  });

  it("belongs to the object right of the caret, and to the document's own object after its brace", () => {
    expect(sort('{"b": |{"d": 1, "c": 2}, "a": 3}')).toBe('{"b": {"c": 2, "d": 1}, "a": 3}');
    expect(sort('{"b": {"d": 1, "c": 2}|, "a": 3}')).toBe('{"a": 3, "b": {"d": 1, "c": 2}}');
    expect(sort('{"b": 1, "a": 2}|')).toBe('{"a": 2, "b": 1}');
    expect(sort('[{"b": 1, "a": 2}, |{"d": 1, "c": 2}]')).toBe('[{"b": 1, "a": 2}, {"c": 2, "d": 1}]');
  });

  it("sorts every object the selection touches", () => {
    expect(sort('|{"b": [{"d": 1, "c": {"f": 1, "e": 2}}], "a": 3}|')).toBe(
      '{"a": 3, "b": [{"c": {"e": 2, "f": 1}, "d": 1}]}',
    );
    expect(sort('{"b": {"d": 1, |"c": 2}, "a": {"f|": 1, "e": 2}, "0": {"h": 1, "g": 2}}')).toBe(
      '{"0": {"h": 1, "g": 2}, "a": {"e": 2, "f": 1}, "b": {"c": 2, "d": 1}}',
    );
    // The outer object is in order already.
    expect(sort('|{"a": {"c": 1, "b": 2}, "d": 3}|')).toBe('{"a": {"b": 2, "c": 1}, "d": 3}');
    expect(sort('|[{"b": 1, "a": 2}, {"d": 1, "c": 2}]|')).toBe('[{"a": 2, "b": 1}, {"c": 2, "d": 1}]');
  });

  it("compares names case-sensitively, unescaped, and keeps the order of duplicates", () => {
    expect(sort('{|"b": 1, "B": 2, "é": 3, "a10": 4, "a2": 5}')).toBe('{"B": 2, "a10": 4, "a2": 5, "b": 1, "é": 3}');
    expect(sort('{|"b": 1, "\\u0061": 2}')).toBe('{"\\u0061": 2, "b": 1}');
    expect(sort('{|"b": 1, "a": "first", "a": "last"}')).toBe('{"a": "first", "a": "last", "b": 1}');
  });

  it("moves comments with their property", () => {
    expect(
      sort(`{ // server
  // the port,
  // not the proxy's
  |"port": 80, // default
  /* name */ "host": "a//b", /* public */
  "debug": false // "last": 1
  // end
}`),
    ).toBe(`{ // server
  "debug": false, // "last": 1
  /* name */ "host": "a//b", /* public */
  // the port,
  // not the proxy's
  "port": 80 // default
  // end
}`);
  });

  it("keeps blank lines, headings and a trailing comma in place", () => {
    expect(sort('{\n  // settings\n\n  |"b": 1,\n\n  // about a\n  "a": 2,\n}')).toBe(
      '{\n  // settings\n\n  // about a\n  "a": 2,\n\n  "b": 1,\n}',
    );
  });

  it("keeps block comments on one line with their value", () => {
    expect(sort('{|"b": 1 /* one */, /* two */ "a": 2 /* 2 */ }')).toBe(
      '{/* two */ "a": 2 /* 2 */, "b": 1 /* one */ }',
    );
  });

  it("is not offered where a line comment would swallow code", () => {
    expect(sort('{ |"b": 1, // one\n  "a": 2 }')).toBeNull();
    expect(sort('{ |"b": 1, //* one */\n  "a": 2 }')).toBeNull();
    expect(sort('{\n  |"b": 1 // one\n  , "a": 2\n}')).toBeNull();
    expect(sort('{ |"b": 1, /* http://b */\n  "a": 2 }')).toBe('{ "a": 2,\n  "b": 1 /* http://b */ }');
  });

  it("reads JSON5 names and strings", () => {
    expect(sort("{|presets: ['it\\'s'], $env: {}, 'a': +1.5}")).toBe("{$env: {}, 'a': +1.5, presets: ['it\\'s']}");
  });

  it("is not offered on a sorted object, outside objects or in a text with a syntax error", () => {
    expect(sort('{|"a": 1, "b": 2}')).toBeNull();
    expect(sort("{|}")).toBeNull();
    expect(sort('[|1, {"b": 1, "a": 2}]')).toBeNull();
    expect(sort("|")).toBeNull();
    for (const text of ['{|"b": 1 "a": 2}', '{|"b": 1, "a": }', '{|"b": 1, "a": 2', '{|"b": "1, "a": 2}', '{|"b" 1}'])
      expect(sort(text), text).toBeNull();
  });

  it("keeps the caret on its property", () => {
    const view = mount('{\n  "bb": 1,\n  "c": tr|ue,\n  "a": 2\n}');
    void intentions(view)[0]!.run();
    const { doc, selection } = view.state;
    expect(doc.toString()).toBe('{\n  "a": 2,\n  "bb": 1,\n  "c": true\n}');
    expect(doc.sliceString(0, selection.main.head)).toBe('{\n  "a": 2,\n  "bb": 1,\n  "c": tr');
  });

  it("leaves the sorted text selected", () => {
    const view = mount('{\n  "|port|": 1,\n  "host": 2,\n  "zone": 3\n}');
    void intentions(view)[0]!.run();
    const { from, to } = view.state.selection.main;
    expect(view.state.sliceDoc(from, to)).toBe('"host": 2,');
    view.dispatch(view.state.replaceSelection("x"));
    expect(view.state.doc.toString()).toBe('{\n  x\n  "port": 1,\n  "zone": 3\n}');

    const all = mount('|{"b": 1, "a": {"d": 1, "c": 2}}|');
    void intentions(all)[0]!.run();
    expect(all.state.selection.main).toMatchObject({ from: 0, to: all.state.doc.length });
  });

  it("works in JSON with comments and not in a read-only document", () => {
    const text = '{|"b": 1, "a": 2}';
    expect(intentions(mount(text, { ...ctx, path: "/p/tsconfig.json", language: "jsonc" }), "jsonc")).toHaveLength(1);
    expect(intentions(mount(text, { ...ctx, readOnly: true }))).toEqual([]);
  });
});

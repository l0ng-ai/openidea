import { afterEach, describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { svelteLanguage } from "@/editor/core/cm/svelte";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";

const views: EditorView[] = [];

await ensureLanguageSemantics("typescript");

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, readOnly = false, language: Extension = javascript({ typescript: true, jsx: true })) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = { doc: 3, path: "/p/a.tsx", language: "typescript", uiMode: "typescript", readOnly };
  const anchor = parts[0]!.length;
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
    extensions: [lspDoc.of(ctx), language],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // An update takes over the finished tree, whatever the time limit of the first parse left out.
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

const TO_DOUBLE = "javascript.singleToDoubleQuotedString";
const TO_SINGLE = "javascript.doubleToSingleQuotedString";

const actionsOf = (view: EditorView) =>
  (languageSemantics("typescript")?.intentions?.(view) ?? []).filter((i) => [TO_DOUBLE, TO_SINGLE].includes(i.id));

/** The code after the action `id` at `¦`, with the new caret as `¦`, or null when none is offered. */
function rewritten(marked: string, id: string, language?: Extension): string | null {
  const view = mount(marked, false, language);
  const action = actionsOf(view).find((i) => i.id === id);
  if (!action) return null;
  void action.run();
  const { head } = view.state.selection.main;
  return `${view.state.sliceDoc(0, head)}¦${view.state.sliceDoc(head)}`;
}

const toDouble = (marked: string, language?: Extension) => rewritten(marked, TO_DOUBLE, language);
const toSingle = (marked: string, language?: Extension) => rewritten(marked, TO_SINGLE, language);

describe("Replace single-quoted string with double-quoted string", () => {
  it.each([
    [String.raw`const s = ¦'hello';`, String.raw`const s = ¦"hello";`],
    [String.raw`const s = 'hel¦lo';`, String.raw`const s = "hel¦lo";`],
    [String.raw`const s = 'a¦';`, String.raw`const s = "a¦";`],
    [String.raw`const s = 'a'¦;`, String.raw`const s = "a"¦;`],
    [String.raw`const s = '¦a' + 'b' + "c";`, String.raw`const s = "¦a" + 'b' + "c";`],
    [String.raw`const s = ¦'';`, String.raw`const s = ¦"";`],
  ])("rewrites %s", (code, expected) => {
    expect(toDouble(code)).toBe(expected);
  });

  it.each([
    [String.raw`const s = ¦'it\'s';`, String.raw`const s = ¦"it's";`],
    [String.raw`const s = 'it\'¦s';`, String.raw`const s = "it'¦s";`],
    ["const s = 'it\\¦'s';", 'const s = "it¦\'s";'],
    [String.raw`const s = ¦'say "hi"';`, String.raw`const s = ¦"say \"hi\"";`],
    [String.raw`const s = ¦'a\\"b';`, String.raw`const s = ¦"a\\\"b";`],
    [String.raw`const s = ¦'\"';`, String.raw`const s = ¦"\"";`],
  ])("escapes and unescapes quotes in %s", (code, expected) => {
    expect(toDouble(code)).toBe(expected);
  });

  it.each([
    [String.raw`const s = ¦'a\\';`, String.raw`const s = ¦"a\\";`],
    [String.raw`const s = ¦'a\\\'';`, String.raw`const s = ¦"a\\'";`],
    [String.raw`const s = ¦'a\\\\';`, String.raw`const s = ¦"a\\\\";`],
  ])("keeps backslash runs in %s", (code, expected) => {
    expect(toDouble(code)).toBe(expected);
  });

  it("keeps other escapes as written", () => {
    expect(toDouble("const s = ¦'\\n\\t\\r\\v\\b\\f\\x41\\x22\\u0041\\u0027\\u{1F600}\\0\\8\\9\\047';")).toBe(
      'const s = ¦"\\n\\t\\r\\v\\b\\f\\x41\\x22\\u0041\\u0027\\u{1F600}\\0\\8\\9\\047";',
    );
  });

  it("keeps line continuations", () => {
    expect(toDouble("const s = ¦'a\\\nb';")).toBe('const s = ¦"a\\\nb";');
  });

  it.each([
    [String.raw`¦'use strict';`, String.raw`¦"use strict";`],
    [String.raw`let a: ¦'a' | 'b' = 'a';`, String.raw`let a: ¦"a" | 'b' = 'a';`],
    ["const s = `a ${¦'b'}`;", 'const s = `a ${¦"b"}`;'],
    ["const el = <A v={¦'x'} />;", 'const el = <A v={¦"x"} />;'],
  ])("rewrites the string at the caret in %s", (code, expected) => {
    expect(toDouble(code)).toBe(expected);
  });

  it.each([
    ["a template literal without substitutions", "const s = `¦plain`;"],
    ["a template literal with substitutions", "const s = `a ${b}¦c`;"],
    ["a tagged template literal", "const s = tag`¦plain`;"],
    ["a template literal type", "type T = `¦plain`;"],
    ["a regular expression", String.raw`const r = /¦a"b'/g;`],
    ["a double-quoted JSX attribute value", String.raw`const el = <A v="¦x" />;`],
    ["a single-quoted JSX attribute value", String.raw`const el = <A v='¦x' />;`],
    ["JSX text", 'const el = <A>¦"x"</A>;'],
    ["a block comment", String.raw`const s = 1; /* ¦'a' */`],
    ["a line comment", String.raw`// ¦'a'`],
    ["the code before a string", String.raw`¦const s = 'a';`],
    ["code next to a string", String.raw`const s = 'a' + ¦x`],
    ["a number", String.raw`const x = ¦1;`],
    ["a double-quoted string", String.raw`const s = ¦"a";`],
  ])("isn't offered in %s", (_, code) => {
    expect(toDouble(code)).toBeNull();
  });
});

describe("Replace double-quoted string with single-quoted string", () => {
  it.each([
    [String.raw`const s = ¦"hello";`, String.raw`const s = ¦'hello';`],
    [String.raw`const s = "say \"¦hi\"";`, String.raw`const s = 'say "¦hi"';`],
    [String.raw`const s = "a"¦;`, String.raw`const s = 'a'¦;`],
    [String.raw`const s = ¦"";`, String.raw`const s = ¦'';`],
  ])("rewrites %s", (code, expected) => {
    expect(toSingle(code)).toBe(expected);
  });

  it.each([
    [String.raw`const s = ¦"say \"hi\"";`, String.raw`const s = ¦'say "hi"';`],
    [String.raw`const s = ¦"it's";`, String.raw`const s = ¦'it\'s';`],
    [String.raw`const s = ¦"a'b\"c";`, String.raw`const s = ¦'a\'b"c';`],
    [String.raw`const s = ¦"\'";`, String.raw`const s = ¦'\'';`],
    [String.raw`const s = ¦"a\\'b";`, String.raw`const s = ¦'a\\\'b';`],
    [String.raw`const s = ¦"a\\\"b";`, String.raw`const s = ¦'a\\"b';`],
  ])("escapes and unescapes quotes in %s", (code, expected) => {
    expect(toSingle(code)).toBe(expected);
  });

  it.each([[String.raw`const s = ¦"a\\";`, String.raw`const s = ¦'a\\';`]])(
    "keeps backslash runs in %s",
    (code, expected) => {
      expect(toSingle(code)).toBe(expected);
    },
  );

  it("keeps other escapes as written", () => {
    expect(toSingle('const s = ¦"\\n\\t\\x22\\u0022\\u{1F600}\\0\\8\\9\\047";')).toBe(
      "const s = ¦'\\n\\t\\x22\\u0022\\u{1F600}\\0\\8\\9\\047';",
    );
  });

  it("keeps line continuations", () => {
    expect(toSingle('const s = ¦"a\\\nb";')).toBe("const s = ¦'a\\\nb';");
  });

  it.each([
    [String.raw`¦"use strict";`, String.raw`¦'use strict';`],
    [String.raw`type T = "¦x";`, String.raw`type T = '¦x';`],
  ])("rewrites the string at the caret in %s", (code, expected) => {
    expect(toSingle(code)).toBe(expected);
  });

  it.each([
    ["a template literal without substitutions", "const s = `¦plain`;"],
    ["a template literal with substitutions", "const s = `a ${b}¦c`;"],
    ["a tagged template literal", "const s = tag`¦plain`;"],
    ["a regular expression", String.raw`const r = /¦a"b'/g;`],
    ["a double-quoted JSX attribute value", String.raw`const el = <A v="¦x" />;`],
    ["a single-quoted JSX attribute value", String.raw`const el = <A v='¦x' />;`],
    ["JSX text", 'const el = <A>¦"x"</A>;'],
    ["a block comment", String.raw`const s = 1; /* ¦"a" */`],
    ["a line comment", String.raw`// ¦"a"`],
    ["code next to a string", String.raw`const s = 'a' + ¦x`],
    ["a number", String.raw`const x = ¦1;`],
    ["a single-quoted string", String.raw`const s = ¦'a';`],
  ])("isn't offered in %s", (_, code) => {
    expect(toSingle(code)).toBeNull();
  });
});

describe("string quote intentions", () => {
  it("rewrites strings in Svelte scripts", () => {
    expect(toDouble("<script>const s = ¦'a';</script>", svelteLanguage)).toBe('<script>const s = ¦"a";</script>');
  });

  it("needs an editable file and an empty selection", () => {
    expect(actionsOf(mount("const s = ¦'a';", true))).toEqual([]);
    expect(actionsOf(mount("const s = '¦a¦';"))).toEqual([]);
    expect(actionsOf(mount("const s = ¦'a';")).map((a) => a.label)).toEqual([
      "Replace single-quoted string with double-quoted string",
    ]);
    expect(actionsOf(mount('const s = ¦"a";')).map((a) => a.label)).toEqual([
      "Replace double-quoted string with single-quoted string",
    ]);
  });

  it("does nothing when the caret leaves the string before the action runs", () => {
    const view = mount("const s = ¦'a';");
    const [action] = actionsOf(view);
    view.dispatch({ selection: { anchor: 0 } });
    void action!.run();
    expect(view.state.doc.toString()).toBe("const s = 'a';");
  });

  it("registers both actions with their catalog labels", () => {
    expect(actionsOf(mount("const s = ¦'a';")).map(({ id, label }) => [id, label])).toEqual([
      [TO_DOUBLE, "Replace single-quoted string with double-quoted string"],
    ]);
    expect(actionsOf(mount('const s = ¦"a";')).map(({ id, label }) => [id, label])).toEqual([
      [TO_SINGLE, "Replace double-quoted string with single-quoted string"],
    ]);
  });
});

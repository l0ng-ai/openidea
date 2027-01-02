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

const MERGE = "javascript.mergeElseIf";
const SPLIT = "javascript.splitElseIf";

const actionsOf = (view: EditorView) =>
  (languageSemantics("typescript")?.intentions?.(view) ?? []).filter((i) => [MERGE, SPLIT].includes(i.id));

/** The code after the action `id` at `¦`, with the new caret as `¦`, or null when none is offered. */
function rewritten(marked: string, id: string, language?: Extension): string | null {
  const view = mount(marked, false, language);
  const action = actionsOf(view).find((i) => i.id === id);
  if (!action) return null;
  void action.run();
  const { head } = view.state.selection.main;
  return `${view.state.sliceDoc(0, head)}¦${view.state.sliceDoc(head)}`;
}

const merge = (marked: string) => rewritten(marked, MERGE);
const split = (marked: string, language?: Extension) => rewritten(marked, SPLIT, language);

describe("Merge 'else-if'", () => {
  it.each([
    ["if (a) b(); ¦else { if (c) d(); }", "if (a) b(); ¦else if (c) d();"],
    ["if (a) b(); else¦ { if (c) d(); }", "if (a) b(); else¦ if (c) d();"],
    ["if (a) b(); else { if (c) d(); }¦", "if (a) b(); else if (c) d();¦"],
    ["if (a) b(); ¦else { if (c) d(); else e(); }", "if (a) b(); ¦else if (c) d(); else e();"],
    ["if (a) b(); ¦else { if (c) d(); else if (e) f(); }", "if (a) b(); ¦else if (c) d(); else if (e) f();"],
    ["if (a) b(); ¦else { if (c) { d(); } }", "if (a) b(); ¦else if (c) { d(); }"],
    ["if (a) b(); ¦else { if (c) d(/* why */); }", "if (a) b(); ¦else if (c) d(/* why */);"],
    ["if (a) b(); else {¦ if (c) d(); }", "if (a) b(); else ¦if (c) d();"],
    ["if (a) b(); else { ¦if (c) d(); }", "if (a) b(); else ¦if (c) d();"],
    ["if (a) b(); else { if (c) d(¦); }", "if (a) b(); else if (c) d(¦);"],
    ["if (a) b(); else { if (c) d(); ¦}", "if (a) b(); else if (c) d();¦"],
  ])("rewrites %s", (code, expected) => {
    expect(merge(code)).toBe(expected);
  });

  it.each([
    ["if (a) {\n  b();\n} ¦else {\n  if (c) {\n    d();\n  }\n}", "if (a) {\n  b();\n} ¦else if (c) {\n  d();\n}"],
    [
      "  if (a) {\n    b();\n  } ¦else {\n    if (c) {\n      d();\n    }\n  }\nz();",
      "  if (a) {\n    b();\n  } ¦else if (c) {\n    d();\n  }\nz();",
    ],
    [
      "if (a) b();\n¦else {\n  if (c) {\n    d();\n  } else {\n    e();\n  }\n}",
      "if (a) b();\n¦else if (c) {\n  d();\n} else {\n  e();\n}",
    ],
  ])("keeps the layout of %s", (code, expected) => {
    expect(merge(code)).toBe(expected);
  });

  it.each([
    ["a block with two statements", "if (a) b(); ¦else { if (c) d(); e(); }"],
    ["an empty statement and an if", "if (a) b(); ¦else { ; if (c) d(); }"],
    ["an empty block", "if (a) b(); ¦else { }"],
    ["another statement", "if (a) b(); ¦else { c(); }"],
    ["an unbraced else", "if (a) b(); ¦else c();"],
    ["an else if", "if (a) b(); ¦else if (c) d();"],
    ["the if branch", "if (¦a) b(); else { if (c) d(); }"],
    ["a statement after the if", "if (a) b(); else { if (c) d(); }\n¦z();"],
    ["an unrelated statement", "¦z();\nif (a) b(); else { if (c) d(); }"],
  ])("isn't offered on %s", (_, code) => {
    expect(merge(code)).toBeNull();
  });

  it.each([
    ["a comment between else and the block", "if (a) b(); ¦else /* why */ { if (c) d(); }"],
    ["a line comment between else and the block", "if (a) b();\n¦else // why\n{\n  if (c) d();\n}"],
    ["a comment before the nested if", "if (a) b(); ¦else { /* why */ if (c) d(); }"],
    ["a comment after the nested if", "if (a) b(); ¦else { if (c) d(); /* why */ }"],
    ["a line comment after the nested if", "if (a) b();\n¦else {\n  if (c) d();\n  // why\n}"],
    ["a comment after the closing brace", "if (a) b(); ¦else { if (c) d(); } // why"],
  ])("isn't offered with %s", (_, code) => {
    expect(merge(code)).toBeNull();
  });

  it.each([
    ["a broken body", "if (a) b(); ¦else { if (c) { d(; } }"],
    ["a broken condition", "if (a) b(); ¦else { if (c d(); }"],
    ["a broken outer condition", "if (a { b(); } ¦else { if (c) d(); }"],
  ])("isn't offered on %s", (_, code) => {
    expect(merge(code)).toBeNull();
  });

  it.each([
    ["an outer if", "if (z) if (a) b(); ¦else { if (c) d(); } else e();"],
    ["an outer if around a loop", "if (z) for (;;) if (a) b(); ¦else { if (c) d(); } else e();"],
    ["an outer if, past an else if", "if (z) if (a) b(); ¦else { if (c) d(); else if (f) g(); } else e();"],
    ["an outer if, past a loop", "if (z) if (a) b(); ¦else { if (c) d(); else while (f) if (g) h(); } else e();"],
  ])("isn't offered when the else of %s would move to the nested if", (_, code) => {
    expect(merge(code)).toBeNull();
  });

  it.each([
    [
      "if (z) if (a) b(); ¦else { if (c) d(); else f(); } else e();",
      "if (z) if (a) b(); ¦else if (c) d(); else f(); else e();",
    ],
    ["if (z) { if (a) b(); ¦else { if (c) d(); } } else e();", "if (z) { if (a) b(); ¦else if (c) d(); } else e();"],
  ])("keeps the else of an outer if in %s", (code, expected) => {
    expect(merge(code)).toBe(expected);
  });

  it.each([
    ["if (a) b(); ¦else { if (c) d() } e();", "if (a) b(); ¦else if (c) d(); e();"],
    ["if (a) b()\n¦else { if (c) d() }\n[1].map(e)", "if (a) b()\n¦else if (c) d();\n[1].map(e)"],
    ["if (a) b()\n¦else { if (c) d() }\ne()", "if (a) b()\n¦else if (c) d()\ne()"],
    ["if (a) b(); ¦else { if (c) d() }; e();", "if (a) b(); ¦else if (c) d(); e();"],
  ])("ends the last statement where the brace did in %s", (code, expected) => {
    expect(merge(code)).toBe(expected);
  });

  it("needs an editable file and an empty selection", () => {
    expect(actionsOf(mount("if (a) b(); ¦else { if (c) d(); }", true))).toEqual([]);
    expect(actionsOf(mount("if (a) b(); ¦el¦se { if (c) d(); }"))).toEqual([]);
    expect(actionsOf(mount("if (a) b(); ¦else { if (c) d(); }")).map((a) => a.id)).toEqual([MERGE]);
  });

  it("does nothing when the statement is gone by the time it runs", () => {
    const view = mount("if (a) b(); ¦else { if (c) d(); }");
    const action = actionsOf(view).find((a) => a.id === MERGE)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x();" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("x();");
  });
});

describe("Split 'else-if'", () => {
  it.each([
    ["if (a) b(); ¦else if (c) d();", "if (a) b(); ¦else {\n  if (c) d();\n}"],
    ["if (a) b(); else¦ if (c) d();", "if (a) b(); else¦ {\n  if (c) d();\n}"],
    ["if (a) b(); else ¦if (c) d();", "if (a) b(); else {\n  ¦if (c) d();\n}"],
    ["if (a) b(); else if¦ (c) d();", "if (a) b(); else {\n  if¦ (c) d();\n}"],
    ["if (a) b(); ¦else if (c) d(); else e();", "if (a) b(); ¦else {\n  if (c) d(); else e();\n}"],
    ["if (a) b(); ¦else if (c) d(); else if (e) f();", "if (a) b(); ¦else {\n  if (c) d(); else if (e) f();\n}"],
    ["if (a) b(); ¦else if (c) { d(); }", "if (a) b(); ¦else {\n  if (c) { d(); }\n}"],
    ["if (a) b(); ¦else if (c) d(/* why */);", "if (a) b(); ¦else {\n  if (c) d(/* why */);\n}"],
    ["if (a) b(); else if (c) d(); ¦else if (e) f();", "if (a) b(); else if (c) d(); ¦else {\n  if (e) f();\n}"],
  ])("rewrites %s", (code, expected) => {
    expect(split(code)).toBe(expected);
  });

  it.each([
    [
      "if (a) {\n  b();\n} ¦else if (c) {\n  d();\n} else {\n  e();\n}",
      "if (a) {\n  b();\n} ¦else {\n  if (c) {\n    d();\n  } else {\n    e();\n  }\n}",
    ],
    [
      "  if (a) {\n    b();\n  } ¦else if (c) {\n    d();\n  }",
      "  if (a) {\n    b();\n  } ¦else {\n    if (c) {\n      d();\n    }\n  }",
    ],
    ["if (a) {\n  b();\n} else ¦if (c) {\n  d();\n}", "if (a) {\n  b();\n} else {\n  ¦if (c) {\n    d();\n  }\n}"],
  ])("keeps the layout of %s", (code, expected) => {
    expect(split(code)).toBe(expected);
  });

  it("leaves the lines of a template string alone", () => {
    expect(split("if (a) b(); ¦else if (c) {\n  d(`\n  one\n`);\n}")).toBe(
      "if (a) b(); ¦else {\n  if (c) {\n    d(`\n  one\n`);\n  }\n}",
    );
  });

  it.each([
    ["a comment between else and if", "if (a) b(); else¦ /* why */ if (c) d();"],
    ["a line comment between else and if", "if (a) b(); else¦ // why\nif (c) d();"],
    ["the condition", "if (a) b(); else if (¦c) d();"],
    ["the body", "if (a) b(); else if (c) ¦d();"],
    ["the outer if", "¦if (a) b(); else if (c) d();"],
    ["the end of the statement", "if (a) b(); else if (c) d();¦"],
    ["an unbraced else", "if (a) b(); ¦else c();"],
    ["an unrelated statement", "¦z();\nif (a) b(); else if (c) d();"],
  ])("isn't offered on %s", (_, code) => {
    expect(split(code)).toBeNull();
  });

  it.each([
    ["a broken condition", "if (a) b(); else¦ if (c { d(); }"],
    ["a broken body", "if (a) b(); else¦ if (c) d(;"],
  ])("isn't offered on %s", (_, code) => {
    expect(split(code)).toBeNull();
  });

  it("needs an editable file and an empty selection", () => {
    expect(actionsOf(mount("if (a) b(); ¦else if (c) d();", true))).toEqual([]);
    expect(actionsOf(mount("if (a) b(); ¦el¦se if (c) d();"))).toEqual([]);
    expect(actionsOf(mount("if (a) b(); ¦else if (c) d();")).map((a) => a.id)).toEqual([SPLIT]);
  });

  it("does nothing when the statement is gone by the time it runs", () => {
    const view = mount("if (a) b(); ¦else if (c) d();");
    const action = actionsOf(view).find((a) => a.id === SPLIT)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x();" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("x();");
  });
});

it("isn't offered in JSX expressions or Svelte template expressions", () => {
  expect(rewritten("const el = <A onClick={() => { if (a) b(); else¦ if (c) d(); }} />;", SPLIT)).toBeNull();
  expect(rewritten("const el = <A onClick={() => { if (a) b(); else { if (c) d(); }¦ }} />;", MERGE)).toBeNull();
  expect(split("<b on:click={() => { if (a) b(); else¦ if (c) d(); }} />", svelteLanguage)).toBeNull();
  expect(rewritten("<b on:click={() => { if (a) b(); else { if (c) d(); }¦ }} />", MERGE, svelteLanguage)).toBeNull();
});

it.each([
  ["Merge 'else-if'", "if (a) b(); ¦else { if (c) d(); }", MERGE],
  ["Split 'else-if'", "if (a) b(); ¦else if (c) d();", SPLIT],
])("has the label %s", (label, code, id) => {
  const actions = actionsOf(mount(code));
  expect(actions.map((a) => a.id)).toEqual([id]);
  expect(actions[0]!.label).toBe(label);
});

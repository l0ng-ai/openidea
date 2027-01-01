import { afterEach, describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { svelteLanguage } from "@/editor/core/cm/svelte";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import { splitDeclaration, splitDeclarationIntentions } from "./splitDeclaration";

const SPLIT = "Split into multiple declarations";
const views: EditorView[] = [];

await ensureLanguageSemantics("typescript");

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, readOnly = false, language: Extension = javascript({ typescript: true, jsx: true })) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = { doc: 3, path: "/p/a.ts", language: "typescript", uiMode: "typescript", readOnly };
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

const actionsOf = (view: EditorView) => splitDeclarationIntentions(view);

/** The code after the action at `¦`, or null when none is offered. */
function split(marked: string, language?: Extension): string | null {
  const view = mount(marked, false, language);
  const [action] = actionsOf(view);
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

describe("Split into multiple declarations", () => {
  it("splits var, let and const declarations into one statement per declarator", () => {
    expect(split("var a¦, b = 3;")).toBe("var a;\nvar b = 3;");
    expect(split("var a, b¦ = 3;")).toBe("var a;\nvar b = 3;");
    expect(split("let a = 1, b = 2, c¦ = 3;")).toBe("let a = 1;\nlet b = 2;\nlet c = 3;");
    expect(split("const x = 1, y = 2;¦")).toBe("const x = 1;\nconst y = 2;");
  });

  it("keeps TypeScript types and initializers", () => {
    expect(split('let a: number = 1, b¦: string = "x";')).toBe('let a: number = 1;\nlet b: string = "x";');
    expect(split("let a: A | B = x, b¦: C & D = y;")).toBe("let a: A | B = x;\nlet b: C & D = y;");
  });

  it("keeps multi-line initializers as written", () => {
    expect(split("const a = {\n  x: 1,\n}, b¦ = 2;")).toBe("const a = {\n  x: 1,\n};\nconst b = 2;");
    expect(split("const a = [\n  1,\n  2,\n], b¦ = 3;")).toBe("const a = [\n  1,\n  2,\n];\nconst b = 3;");
    expect(split("const a = {\n    x: 1,\n  }, b¦ = 2;")).toBe("const a = {\n    x: 1,\n  };\nconst b = 2;");
  });

  it("indents the following lines like the first", () => {
    expect(split("function f() {\n  let a = 1, b¦ = 2;\n}")).toBe("function f() {\n  let a = 1;\n  let b = 2;\n}");
    expect(split("if (x) {\n\tlet a = 1, b¦ = 2;\n}")).toBe("if (x) {\n\tlet a = 1;\n\tlet b = 2;\n}");
  });

  it("keeps the style without semicolons", () => {
    expect(split("let a = 1, b¦ = 2\n")).toBe("let a = 1\nlet b = 2\n");
    expect(split("let a = 1, b¦ = 2")).toBe("let a = 1\nlet b = 2");
    expect(split("let a = 1, b¦ = 2\nfoo()")).toBe("let a = 1\nlet b = 2\nfoo()");
  });

  it("splits at commas of the declaration, not of its initializers", () => {
    expect(split("let a = f(1, 2), b¦ = 3;")).toBe("let a = f(1, 2);\nlet b = 3;");
    expect(split("const f = (a, b) => a + b, g¦ = 1;")).toBe("const f = (a, b) => a + b;\nconst g = 1;");
    expect(split("const m = new Map<string, number>(), b¦ = 1;")).toBe(
      "const m = new Map<string, number>();\nconst b = 1;",
    );
  });

  it("splits a declaration in a switch case", () => {
    expect(split("switch (x) {\n  case 1:\n    let a = 1, b¦ = 2;\n}")).toBe(
      "switch (x) {\n  case 1:\n    let a = 1;\n    let b = 2;\n}",
    );
  });

  it("keeps comments inside initializers and after the statement", () => {
    expect(split("let a = /* c */ 1, b¦ = 2;")).toBe("let a = /* c */ 1;\nlet b = 2;");
    expect(split("let a = f(/* c */ 1), b¦ = 2;")).toBe("let a = f(/* c */ 1);\nlet b = 2;");
    expect(split("let a = 1, b¦ = 2; // why")).toBe("let a = 1;\nlet b = 2; // why");
  });

  it("is offered with the caret anywhere in the declaration", () => {
    for (const code of ["¦var a, b = 3;", "var¦ a, b = 3;", "var a¦, b = 3;", "var a, b = 3¦;", "var a, b = 3;¦"])
      expect(split(code), code).toBe("var a;\nvar b = 3;");
  });

  it("puts the caret on the second declaration", () => {
    const view = mount("var a¦, b = 3;");
    const [action] = actionsOf(view);
    expect(action).toBeDefined();
    void action!.run();
    expect(view.state.doc.toString()).toBe("var a;\nvar b = 3;");
    expect(view.state.selection.main.head).toBe("var a;\n".length);

    const indented = mount("function f() {\n  let a = 1, b¦ = 2;\n}");
    void actionsOf(indented)[0]!.run();
    const doc = indented.state.doc.toString();
    expect(doc).toBe("function f() {\n  let a = 1;\n  let b = 2;\n}");
    expect(indented.state.selection.main.head).toBe(doc.indexOf("let b = 2"));
  });

  it("returns the edit and its caret from the pure helper", () => {
    const view = mount("var a¦, b = 3;");
    expect(splitDeclaration(view.state, view.state.selection.main.head)).toEqual({
      from: 0,
      to: 13,
      insert: "var a;\nvar b = 3;",
      caret: 7,
    });
  });

  it.each([
    ["a comment between declarators", "let a = 1, // c\n b¦ = 2;"],
    ["a comment after the caret", "let a¦ = 1, // c\n b = 2;"],
    ["a block comment between declarators", "let a = 1, /* c */ b¦ = 2;"],
    ["a destructured object", "const {a} = o, b¦ = 1;"],
    ["a destructured array", "const [a] = x, b¦ = 1;"],
    ["nested destructuring", "const { a: [b] } = o, c¦ = 1;"],
    ["a rest pattern", "const [...rest] = arr, b¦ = 1;"],
    ["a for initializer", "for (let i¦ = 0, j = 1; i < n; i++) {}"],
    ["an exported declaration", "export const a¦ = 1, b = 2;"],
    ["a declared declaration", "declare const a¦: number, b: string;"],
    ["an exported declared declaration", "export declare const a¦: number, b: string;"],
    ["a labelled declaration", "l: var a¦ = 1, b = 2;"],
    ["a single declaration", "let a¦ = 1;"],
    ["a typed single declaration", "const a¦: number = 1;"],
    ["an unbraced if body", "if (x) var a¦ = 1, b = 2;"],
    ["incomplete code", "let a¦ = 1, b"],
    ["a missing initializer", "let a¦ = 1, b ="],
    ["a broken initializer", "let a¦ = 1, b = 2 +;"],
  ])("isn't offered for %s", (_, code) => {
    expect(split(code)).toBeNull();
  });

  it("isn't offered with the caret in a comment or outside the declaration", () => {
    expect(split("let a = /* c¦ */ 1, b = 2;")).toBeNull();
    expect(split("let a = 1, // c¦\n b = 2;")).toBeNull();
    expect(split("let a = 1, b = 2; // c¦")).toBeNull();
    expect(split("foo¦();\nlet a = 1, b = 2;")).toBeNull();
    expect(split("¦  let a = 1, b = 2;")).toBeNull();
  });

  it("needs a caret in a file that can be edited", () => {
    expect(actionsOf(mount("let a¦ = 1, b = 2;", true))).toEqual([]);
    expect(actionsOf(mount("let a¦ = 1, b¦ = 2;"))).toEqual([]);
  });

  it("is registered as a language intention with its label", () => {
    const view = mount("let a¦ = 1, b = 2;");
    const actions = languageSemantics("typescript")?.intentions?.(view) ?? [];
    expect(actions.find((i) => i.id === "javascript.splitDeclaration")?.label).toBe(SPLIT);
    expect(actionsOf(view).map((i) => i.label)).toEqual([SPLIT]);
  });

  it("does nothing when the declaration is gone by the time it runs", () => {
    const view = mount("let a¦ = 1, b = 2;");
    const [action] = actionsOf(view);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x();" } });
    void action!.run();
    expect(view.state.doc.toString()).toBe("x();");
  });
});

describe("Split into multiple declarations in a Svelte component", () => {
  it("splits declarations in the script", () => {
    expect(split("<script>let a = 1, b¦ = 2;</script>", svelteLanguage)).toBe(
      "<script>let a = 1;\nlet b = 2;</script>",
    );
  });

  it("leaves Svelte's own @const binding alone", () => {
    expect(split("{@const a¦ = 1, b = 2}", svelteLanguage)).toBeNull();
  });
});

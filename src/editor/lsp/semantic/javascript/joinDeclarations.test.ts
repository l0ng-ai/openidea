import { afterEach, describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { svelteLanguage } from "@/editor/core/cm/svelte";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import { joinDeclarations, joinDeclarationsIntentions } from "./joinDeclarations";

const JOIN = "Join subsequent variable declarations";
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

const actionsOf = (view: EditorView) => joinDeclarationsIntentions(view);

/** The code after the action at `¦`, or null when none is offered. */
function join(marked: string, language?: Extension): string | null {
  const view = mount(marked, false, language);
  const [action] = actionsOf(view);
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

describe("Join subsequent variable declarations", () => {
  it("joins var, let and const declarations", () => {
    expect(join("var a¦ = 5; var b = 7;")).toBe("var a = 5, b = 7;");
    expect(join("var a¦; var b;")).toBe("var a, b;");
    expect(join("let a¦ = 1; let b = 2;")).toBe("let a = 1, b = 2;");
    expect(join("const a¦ = 1; const b = 2;")).toBe("const a = 1, b = 2;");
  });

  it("joins all the following declarations of the same kind", () => {
    expect(join("let a¦ = 1; let b = 2; let c = 3;")).toBe("let a = 1, b = 2, c = 3;");
    expect(join("const a¦ = 1; const b = 2; const c = 3; const d = 4;")).toBe("const a = 1, b = 2, c = 3, d = 4;");
  });

  it("stops at a declaration of another kind, another statement, a comment or destructuring", () => {
    expect(join("let a¦ = 1; let b = 2; const c = 3;")).toBe("let a = 1, b = 2; const c = 3;");
    expect(join("let a¦ = 1; let b = 2; foo(); let c = 3;")).toBe("let a = 1, b = 2; foo(); let c = 3;");
    expect(join("let a¦ = 1; let b = 2; // c\nlet c = 3;")).toBe("let a = 1, b = 2; // c\nlet c = 3;");
    expect(join("let a¦ = 1; let b = 2; let {c} = o;")).toBe("let a = 1, b = 2; let {c} = o;");
    expect(join("let a¦ = 1; let b = 2; export let c = 3;")).toBe("let a = 1, b = 2; export let c = 3;");
  });

  it("joins declarations that already have several declarators", () => {
    expect(join("let a = 1, b¦ = 2; let c = 3;")).toBe("let a = 1, b = 2, c = 3;");
    expect(join("let a¦ = 1, b = 2; let c = 3, d = 4;")).toBe("let a = 1, b = 2, c = 3, d = 4;");
  });

  it("keeps TypeScript types and initializers", () => {
    expect(join('let a¦: number = 1; let b: string = "x";')).toBe('let a: number = 1, b: string = "x";');
    expect(join("const a¦: A | B = x; const b: C & D = y;")).toBe("const a: A | B = x, b: C & D = y;");
  });

  it("keeps multi-line initializers as written", () => {
    expect(join("const a¦ = {\n  x: 1,\n};\nconst b = 2;")).toBe("const a = {\n  x: 1,\n}, b = 2;");
    expect(join("const a¦ = 1;\nconst b = {\n  x: 2,\n};")).toBe("const a = 1, b = {\n  x: 2,\n};");
  });

  it("keeps the style without semicolons", () => {
    expect(join("let a¦ = 1\nlet b = 2\n")).toBe("let a = 1, b = 2\n");
    expect(join("let a¦ = 1\nlet b = 2")).toBe("let a = 1, b = 2");
    expect(join("let a¦ = 1\nlet b = 2\nfoo()")).toBe("let a = 1, b = 2\nfoo()");
  });

  it("takes the semicolon style from the last joined declaration", () => {
    expect(join("let a¦ = 1\nlet b = 2;")).toBe("let a = 1, b = 2;");
    expect(join("let a¦ = 1; let b = 2")).toBe("let a = 1, b = 2");
  });

  it("joins declarations in a block, indented as they are", () => {
    expect(join("function f() {\n  let a¦ = 1;\n  let b = 2;\n}")).toBe("function f() {\n  let a = 1, b = 2;\n}");
    expect(join("if (x) {\n\tlet a¦ = 1;\n\tlet b = 2;\n}")).toBe("if (x) {\n\tlet a = 1, b = 2;\n}");
  });

  it("joins a declaration in a switch case", () => {
    expect(join("switch (x) {\n  case 1:\n    let a¦ = 1;\n    let b = 2;\n}")).toBe(
      "switch (x) {\n  case 1:\n    let a = 1, b = 2;\n}",
    );
  });

  it("keeps comments inside initializers and after the last statement", () => {
    expect(join("let a¦ = /* c */ 1; let b = 2;")).toBe("let a = /* c */ 1, b = 2;");
    expect(join("let a¦ = f(1, 2); let b = f(3, 4);")).toBe("let a = f(1, 2), b = f(3, 4);");
    expect(join("let a¦ = 1 /* c */; let b = 2;")).toBe("let a = 1 /* c */, b = 2;");
    expect(join("let a¦ = 1; let b = 2; // why")).toBe("let a = 1, b = 2; // why");
  });

  it("is offered with the caret anywhere in the first declaration", () => {
    for (const code of [
      "¦var a = 5; var b = 7;",
      "var¦ a = 5; var b = 7;",
      "var a¦ = 5; var b = 7;",
      "var a = 5¦; var b = 7;",
      "var a = 5;¦ var b = 7;",
    ])
      expect(join(code), code).toBe("var a = 5, b = 7;");
  });

  it("puts the caret at the same offset in the joined declaration", () => {
    const view = mount("var a¦ = 5; var b = 7;");
    const [action] = actionsOf(view);
    expect(action).toBeDefined();
    void action!.run();
    const doc = view.state.doc.toString();
    expect(doc).toBe("var a = 5, b = 7;");
    // The caret stays right after `a`, where it was before the join.
    expect(view.state.selection.main.head).toBe(doc.indexOf("var a") + "var a".length);
  });

  it("returns the edit and its caret from the pure helper", () => {
    const view = mount("var a¦ = 5; var b = 7;");
    expect(joinDeclarations(view.state, view.state.selection.main.head)).toEqual({
      from: 0,
      to: 21,
      insert: "var a = 5, b = 7;",
      caret: 5,
    });
  });

  it.each([
    ["a destructured first declaration", "const {a}¦ = o; const b = 1;"],
    ["a destructured array", "const [a]¦ = x; const b = 1;"],
    ["a rest pattern", "const [...rest]¦ = arr; const b = 1;"],
    ["a destructured following declaration", "const a¦ = 1; const {b} = o;"],
    ["an array-destructured following declaration", "const a¦ = 1; const [b] = o;"],
    ["a comment between declarations", "let a¦ = 1; // c\nlet b = 2;"],
    ["a block comment between declarations", "let a¦ = 1; /* c */ let b = 2;"],
    ["a comment after the keyword", "let /* c */ a¦ = 1; let b = 2;"],
    ["an exported first declaration", "export let a¦ = 1; let b = 2;"],
    ["an exported following declaration", "let a¦ = 1; export let b = 2;"],
    ["a declared declaration", "declare const a¦: number; const b: string;"],
    ["a declared following declaration", "const a¦ = 1; declare const b: number;"],
    ["a for initializer", "for (let i¦ = 0; i < n; i++) {}"],
    ["a for header before a block declaration", "for (let i¦ = 0; i < n; i++) {\n  let a = 1;\n}"],
    ["a labelled declaration", "l: var a¦ = 1; var b = 2;"],
    ["an unbraced if body", "if (x) var a¦ = 1; var b = 2;"],
    ["a single declaration", "let a¦ = 1;"],
    ["different keywords", "var a¦ = 1; let b = 2;"],
    ["non-adjacent declarations", "let a¦ = 1; foo(); let b = 2;"],
    ["the last declaration", "let a = 1; let b¦ = 2;"],
    ["an incomplete following declaration", "let a¦ = 1; let b ="],
    ["a broken following initializer", "let a¦ = 1; let b = 2 +;"],
    ["a broken first initializer", "let a¦ = 1 +; let b = 2;"],
  ])("isn't offered for %s", (_, code) => {
    expect(join(code)).toBeNull();
  });

  it("isn't offered with the caret in a comment or outside the declaration", () => {
    expect(join("var a = /* c¦ */ 5; var b = 7;")).toBeNull();
    expect(join("var a = 5; // c¦\nvar b = 7;")).toBeNull();
    expect(join("foo¦();\nvar a = 5; var b = 7;")).toBeNull();
    expect(join("¦  var a = 5; var b = 7;")).toBeNull();
  });

  it("needs a caret in a file that can be edited", () => {
    expect(actionsOf(mount("var a¦ = 5; var b = 7;", true))).toEqual([]);
    expect(actionsOf(mount("var a¦ = 5; var b¦ = 7;"))).toEqual([]);
  });

  it("is registered as a language intention with its label", () => {
    const view = mount("var a¦ = 5; var b = 7;");
    const actions = languageSemantics("typescript")?.intentions?.(view) ?? [];
    expect(actions.find((i) => i.id === "javascript.joinDeclarations")?.label).toBe(JOIN);
    expect(actionsOf(view).map((i) => i.label)).toEqual([JOIN]);
  });

  it("does nothing when the declaration is gone by the time it runs", () => {
    const view = mount("var a¦ = 5; var b = 7;");
    const [action] = actionsOf(view);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x();" } });
    void action!.run();
    expect(view.state.doc.toString()).toBe("x();");
  });
});

describe("Join subsequent variable declarations in a Svelte component", () => {
  it("joins declarations in the script", () => {
    expect(join("<script>let a¦ = 1; let b = 2;</script>", svelteLanguage)).toBe("<script>let a = 1, b = 2;</script>");
  });

  it("leaves Svelte's own @const binding alone", () => {
    expect(join("{@const a¦ = 1, b = 2}", svelteLanguage)).toBeNull();
  });
});

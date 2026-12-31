import { afterEach, describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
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

const ADD = "javascript.addBraces";
const REMOVE = "javascript.removeBraces";

const actionsOf = (view: EditorView) =>
  (languageSemantics("typescript")?.intentions?.(view) ?? []).filter((i) => [ADD, REMOVE].includes(i.id));

/** The code after the action `id` at `¦`, with the new caret as `¦`, or null when none is offered. */
function rewritten(marked: string, id: string, language?: Extension): string | null {
  const view = mount(marked, false, language);
  const action = actionsOf(view).find((i) => i.id === id);
  if (!action) return null;
  void action.run();
  const { head } = view.state.selection.main;
  return `${view.state.sliceDoc(0, head)}¦${view.state.sliceDoc(head)}`;
}

const add = (marked: string) => rewritten(marked, ADD);
const remove = (marked: string) => rewritten(marked, REMOVE);

describe("Add braces", () => {
  it.each([
    ["¦if (a) b();", "¦if (a) { b(); }"],
    ["if (a) ¦b();", "if (a) { ¦b(); }"],
    ["if (a) b¦();", "if (a) { b¦(); }"],
    ["if (a) b();¦", "if (a) { b();¦ }"],
    ["if (¦a) b();", "if (¦a) { b(); }"],
    ["¦if (a) b(); else c();", "¦if (a) { b(); } else c();"],
    ["¦if (a) b()\nelse c()", "¦if (a) { b() }\nelse c()"],
    ["if (a) b(); ¦else c();", "if (a) b(); ¦else { c(); }"],
    ["if (a) b(); else¦ c();", "if (a) b(); else¦ { c(); }"],
    ["¦for (let i = 0; i < n; i++) f(i);", "¦for (let i = 0; i < n; i++) { f(i); }"],
    ["¦for (const x of xs) f(x);", "¦for (const x of xs) { f(x); }"],
    ["for (const x of xs) ¦f(x);", "for (const x of xs) { ¦f(x); }"],
    ["¦for (const k in o) f(k);", "¦for (const k in o) { f(k); }"],
    ["¦for await (const x of xs) f(x);", "¦for await (const x of xs) { f(x); }"],
    ["¦while (a) b();", "¦while (a) { b(); }"],
    ["while (a¦) b();", "while (a¦) { b(); }"],
    ["while (a) ¦b();", "while (a) { ¦b(); }"],
    ["¦do x(); while (c);", "¦do { x(); } while (c);"],
    ["do¦ x(); while (c);", "do¦ { x(); } while (c);"],
    ["do ¦x(); while (c);", "do { ¦x(); } while (c);"],
    ["¦while (a) label: b();", "¦while (a) { label: b(); }"],
    ["¦if (a) label: b(); else c();", "¦if (a) { label: b(); } else c();"],
    ["¦for (;;) /* c */ f();", "¦for (;;) { /* c */ f(); }"],
    ["label: ¦if (a) b();", "label: ¦if (a) { b(); }"],
    ["¦if (a);", "¦if (a) { ; }"],
    ["¦if (a) ; else b();", "¦if (a) { ; } else b();"],
  ])("rewrites %s", (code, expected) => {
    expect(add(code)).toBe(expected);
  });

  it.each([
    ["¦if (a)\n  b();", "¦if (a) {\n  b();\n}"],
    ["¦if (a)\n    b();", "¦if (a) {\n    b();\n}"],
    ["if (a)\n  ¦b();", "if (a) {\n  ¦b();\n}"],
    ["  ¦if (a)\n    b();\n  z();", "  ¦if (a) {\n    b();\n  }\n  z();"],
    ["¦if (a)\n  // why\n  b();", "¦if (a) {\n  // why\n  b();\n}"],
    ["¦if (a) /* c */\n  b();", "¦if (a) { /* c */\n  b();\n}"],
    ["¦for (const x of xs)\n  f(x);", "¦for (const x of xs) {\n  f(x);\n}"],
    ["¦while (a)\n  b();", "¦while (a) {\n  b();\n}"],
    ["¦do\n  x();\nwhile (c);", "¦do {\n  x();\n}\nwhile (c);"],
    ["¦if (a) /* c */ b(\n  1);", "¦if (a) { /* c */ b(\n    1);\n}"],
  ])("keeps the layout of %s", (code, expected) => {
    expect(add(code)).toBe(expected);
  });

  it.each([
    ["a gap comment", "¦if (a) /* c */ b();", "¦if (a) { /* c */ b(); }"],
    ["a header line comment", "¦if (a) // c\n  b();", "¦if (a) { // c\n  b();\n}"],
    ["a line comment before the body", "if (a)\n  // why\n  ¦b();", "if (a) {\n  // why\n  ¦b();\n}"],
    ["a comment after the statement", "¦if (a) b(); // c\nelse c();", "¦if (a) { b(); } // c\nelse c();"],
    ["a body line comment", "if (a) // c\n  ¦b();", "if (a) { // c\n  ¦b();\n}"],
    ["a multi-line gap comment", "¦if (a) /* one\n two */ b();", "¦if (a) { /* one\n two */ b();\n}"],
    [
      "a multi-line gap comment with the caret on the body",
      "if (a) /* one\n two */ b¦();",
      "if (a) { /* one\n two */ b¦();\n}",
    ],
  ])("keeps %s", (_, code, expected) => {
    expect(add(code)).toBe(expected);
  });

  it.each([
    ["the caret inside a block comment", "if (a) /* c¦ */ b();"],
    ["the caret inside a gap block comment", "if (a) /* ¦c */ b();"],
    ["the caret inside a line comment", "if (a) // ¦c\n  b();"],
  ])("isn't offered with %s", (_, code) => {
    expect(add(code)).toBeNull();
  });

  it.each([
    ["a block body", "¦if (a) { b(); }"],
    ["a block else body", "if (a) b(); ¦else { c(); }"],
    ["an else-if chain", "if (a) b(); ¦else if (c) d();"],
    ["an unrelated statement", "¦z();\nif (a) b();"],
    ["a statement after the if", "if (a) b();\n¦z();"],
    ["a comment", "if (a) b(); // ¦c"],
    ["an arrow function", "const f = (x) => x¦ + 1;"],
    ["a function call", "f(¦a, b);"],
  ])("isn't offered with %s", (_, code) => {
    expect(add(code)).toBeNull();
  });

  it.each([
    ["a broken condition", "¦if (a { b(); }"],
    ["a broken body", "¦if (a) x(;"],
    ["a broken loop", "¦while (a) b(;"],
  ])("isn't offered on %s", (_, code) => {
    expect(add(code)).toBeNull();
  });

  it("braces only the else-if branch the caret is on", () => {
    expect(add("if (a) b(); else ¦if (c) d();")).toBe("if (a) b(); else ¦if (c) { d(); }");
    expect(add("if (a) b(); else if (c) d(); ¦else e();")).toBe("if (a) b(); else if (c) d(); ¦else { e(); }");
  });

  it("acts on the innermost control-flow statement at the caret", () => {
    expect(add("¦if (a) if (b) c();")).toBe("¦if (a) { if (b) c(); }");
    expect(add("if (a) ¦if (b) c();")).toBe("if (a) ¦if (b) { c(); }");
    expect(add("if (a) { ¦if (b) c(); }")).toBe("if (a) { ¦if (b) { c(); } }");
  });

  it("acts on the statement at the caret between adjacent statements", () => {
    expect(add("if (a) b();¦if (c) d();")).toBe("if (a) b();¦if (c) { d(); }");
    expect(add("if (a) { b(); }¦if (c) d();")).toBe("if (a) { b(); }¦if (c) { d(); }");
    expect(add("if (a) b¦();if (c) d();")).toBe("if (a) { b¦(); }if (c) d();");
  });

  it("needs an editable file and an empty selection", () => {
    expect(actionsOf(mount("¦if (a) b();", true))).toEqual([]);
    expect(actionsOf(mount("if (a) ¦b();¦"))).toEqual([]);
    expect(actionsOf(mount("¦if (a) b();")).map((a) => a.id)).toEqual([ADD]);
  });

  it("does nothing when the statement is gone by the time it runs", () => {
    const view = mount("¦if (a) b();");
    const action = actionsOf(view).find((a) => a.id === ADD)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x();" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("x();");
  });
});

describe("Remove braces", () => {
  it.each([
    ["¦if (a) { b(); }", "¦if (a) b();"],
    ["if (a) { ¦b(); }", "if (a) ¦b();"],
    ["if (a) { b¦(); }", "if (a) b¦();"],
    ["if (a) { b(); }¦", "if (a) b();¦"],
    ["¦if (a) { b(); } else { c(); }", "¦if (a) b(); else { c(); }"],
    ["if (a) b(); ¦else { c(); }", "if (a) b(); ¦else c();"],
    ["¦for (let i = 0; i < n; i++) { f(i); }", "¦for (let i = 0; i < n; i++) f(i);"],
    ["¦for (const x of xs) { f(x); }", "¦for (const x of xs) f(x);"],
    ["¦for (const k in o) { f(k); }", "¦for (const k in o) f(k);"],
    ["¦for await (const x of xs) { f(x); }", "¦for await (const x of xs) f(x);"],
    ["¦while (a) { b(); }", "¦while (a) b();"],
    ["¦while (a) { label: b(); }", "¦while (a) label: b();"],
    ["¦do { x(); } while (c);", "¦do x(); while (c);"],
    ["¦if (a) { ; }", "¦if (a) ;"],
    ["¦if (a) { b(/* c */); }", "¦if (a) b(/* c */);"],
    ["¦if (a) { b(); } // c", "¦if (a) b(); // c"],
    ["¦if (a) { b(); } else if (c) { d(); }", "¦if (a) b(); else if (c) { d(); }"],
    ["if (a) b(); else if (c) { d(); }¦", "if (a) b(); else if (c) d();¦"],
    ["if (a) b(); else if (c) { ¦d(); }", "if (a) b(); else if (c) ¦d();"],
  ])("rewrites %s", (code, expected) => {
    expect(remove(code)).toBe(expected);
  });

  it.each([
    ["¦if (a) {\n  b();\n}", "¦if (a)\n  b();"],
    ["¦if (a) {\n    b();\n}", "¦if (a)\n    b();"],
    ["if (a) {\n  ¦b();\n}", "if (a)\n  ¦b();"],
    ["  ¦if (a) {\n    b();\n  }\n  z();", "  ¦if (a)\n    b();\n  z();"],
    ["¦if (a) {\n  b();\n} else {\n  c();\n}", "¦if (a)\n  b();\nelse {\n  c();\n}"],
    ["if (a) b();\n¦else {\n  c();\n}", "if (a) b();\n¦else\n  c();"],
    ["¦for (const x of xs) {\n  f(x);\n}", "¦for (const x of xs)\n  f(x);"],
    ["¦while (a) {\n  b();\n}", "¦while (a)\n  b();"],
    ["¦do {\n  x();\n} while (c);", "¦do\n  x();\nwhile (c);"],
    ["¦do {\n  x();\n}\nwhile (c);", "¦do\n  x();\nwhile (c);"],
  ])("keeps the layout of %s", (code, expected) => {
    expect(remove(code)).toBe(expected);
  });

  it("adds a semicolon only where the statement needs one", () => {
    expect(remove("¦if (a) { b() } else c();")).toBe("¦if (a) b(); else c();");
    expect(remove("¦if (a) { b() }\nelse c();")).toBe("¦if (a) b()\nelse c();");
    expect(remove("¦do { x() } while (c);")).toBe("¦do x(); while (c);");
    expect(remove("¦do { x() }\nwhile (c);")).toBe("¦do x()\nwhile (c);");
    expect(remove("¦if (a) { b() }\n(c)()")).toBe("¦if (a) b();\n(c)()");
    expect(remove("¦if (a) { b() } [c]")).toBe("¦if (a) b(); [c]");
    expect(remove("¦if (a) {\n  b()\n} else c();")).toBe("¦if (a)\n  b()\nelse c();");
    expect(remove("¦if (a) {\n  b()\n}\nelse c();")).toBe("¦if (a)\n  b()\nelse c();");
  });

  it.each([
    ["a let declaration", "¦if (a) { let x = 1; }"],
    ["a const declaration", "¦if (a) { const x = 1; }"],
    ["a var declaration", "¦if (a) { var x = 1; }"],
    ["a function declaration", "¦if (a) { function f() {} }"],
    ["a class declaration", "¦if (a) { class C {} }"],
    ["a using declaration", "¦if (a) { using x = r; }"],
    ["an interface declaration", "¦if (a) { interface I {} }"],
    ["a type alias", "¦if (a) { type T = 1; }"],
  ])("isn't offered around %s", (_, code) => {
    expect(remove(code)).toBeNull();
  });

  it("skips removing braces when an else would bind to another if", () => {
    expect(remove("¦if (a) { if (b) f(); } else g();")).toBeNull();
    expect(remove("¦if (a) { while (c) if (b) f(); } else g();")).toBeNull();
    expect(remove("¦if (a) { for (;;) if (b) f(); } else g();")).toBeNull();
    expect(remove("¦if (a) { label: if (b) f(); } else g();")).toBeNull();
    expect(remove("¦if (a) { if (b) f(); else if (c) g(); } else h();")).toBeNull();
    expect(remove("¦if (a) { if (b) f(); else while (c) if (d) g(); } else h();")).toBeNull();
    expect(remove("¦if (a) { if (b) f(); else label: if (c) g(); } else h();")).toBeNull();
  });

  it("still removes braces when no else can bind differently", () => {
    expect(remove("¦if (a) { if (b) f(); }")).toBe("¦if (a) if (b) f();");
    expect(remove("¦if (a) { if (b) f(); else g(); } else h();")).toBe("¦if (a) if (b) f(); else g(); else h();");
    expect(remove("¦if (a) { do if (b) f(); while (c); } else g();")).toBe(
      "¦if (a) do if (b) f(); while (c); else g();",
    );
  });

  it.each([
    ["a comment after the statement", "¦if (a) { b(); /* c */ }"],
    ["a comment before the statement", "¦if (a) { /* c */ b(); }"],
    ["a line comment inside the braces", "¦if (a) { // c\n  b();\n}"],
    ["a comment between else and the braces", "if (a) b(); ¦else /* c */ { c(); }"],
    ["a comment between the header and the braces", "¦if (a) /* c */ { b(); }"],
  ])("isn't offered with %s", (_, code) => {
    expect(remove(code)).toBeNull();
  });

  it("leaves else-if chains alone", () => {
    expect(remove("if (a) b(); ¦else { if (c) d(); }")).toBeNull();
    expect(remove("¦if (a) { if (b) c(); } else if (d) e();")).toBeNull();
  });

  it.each([
    ["an unbraced body", "¦if (a) b();"],
    ["a block with two statements", "¦if (a) { b(); c(); }"],
    ["an empty block", "¦if (a) {}"],
    ["an unrelated statement", "¦z();\nif (a) { b(); }"],
    ["a statement after the block", "if (a) { b(); }\n¦z();"],
    ["a comment", "if (a) { b(); } // ¦c"],
  ])("isn't offered with %s", (_, code) => {
    expect(remove(code)).toBeNull();
  });

  it.each([
    ["a broken block", "¦if (a) { x( }"],
    ["a broken condition", "¦if (a { b(); }"],
    ["a broken loop", "¦while (a) { b(; }"],
  ])("isn't offered on %s", (_, code) => {
    expect(remove(code)).toBeNull();
  });

  it("needs an editable file and an empty selection", () => {
    expect(actionsOf(mount("¦if (a) { b(); }", true))).toEqual([]);
    expect(actionsOf(mount("if (a) { ¦b();¦ }"))).toEqual([]);
    expect(actionsOf(mount("¦if (a) { b(); }")).map((a) => a.id)).toEqual([REMOVE]);
  });

  it("does nothing when the statement is gone by the time it runs", () => {
    const view = mount("¦if (a) { b(); }");
    const action = actionsOf(view).find((a) => a.id === REMOVE)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x();" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("x();");
  });
});

it.each([
  ["Add braces to 'if' statement", "¦if (a) b();"],
  ["Add braces to 'else' statement", "if (a) b(); ¦else c();"],
  ["Add braces to 'for' statement", "¦for (;;) f();"],
  ["Add braces to 'for' statement", "¦for (const x of xs) f(x);"],
  ["Add braces to 'while' statement", "¦while (a) b();"],
  ["Add braces to 'do' statement", "¦do b(); while (a);"],
  ["Remove braces from 'if' statement", "¦if (a) { b(); }"],
  ["Remove braces from 'else' statement", "if (a) b(); ¦else { c(); }"],
  ["Remove braces from 'for' statement", "¦for (;;) { f(); }"],
  ["Remove braces from 'for' statement", "¦for (const x of xs) { f(x); }"],
  ["Remove braces from 'while' statement", "¦while (a) { b(); }"],
  ["Remove braces from 'do' statement", "¦do { b(); } while (a);"],
])("has the label %s", (label, code) => {
  expect(actionsOf(mount(code)).map((a) => a.label)).toEqual([label]);
});

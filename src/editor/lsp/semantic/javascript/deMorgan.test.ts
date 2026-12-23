import { afterEach, describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState } from "@codemirror/state";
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
function mount(marked: string, readOnly = false, jsx = true) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = { doc: 3, path: "/p/a.ts", language: "typescript", uiMode: "typescript", readOnly };
  const anchor = parts[0]!.length;
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
    extensions: [lspDoc.of(ctx), javascript({ typescript: true, jsx })],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // An update takes over the finished tree, whatever the time limit of the first parse left out.
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

const actionOf = (view: EditorView) =>
  (languageSemantics("typescript")?.intentions?.(view) ?? []).find((i) => i.id === "javascript.deMorgan");

/** The code after the action at `¦`, or null when it isn't offered. */
function rewritten(marked: string, jsx = true): string | null {
  const view = mount(marked, false, jsx);
  const action = actionOf(view);
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

describe("De Morgan's laws", () => {
  it.each([
    ["if (a ¦&& b) {}", "if (!(!a || !b)) {}"],
    ["if (a ||¦ b) {}", "if (!(!a && !b)) {}"],
    ["if (a && b ¦&& c) {}", "if (!(!a || !b || !c)) {}"],
    ["if (a ¦&& b && c) {}", "if (!(!a || !b || !c)) {}"],
    ["if (a ¦&& b || c) {}", "if (!(!a || !b) || c) {}"],
    ["if (a && b ¦|| c) {}", "if (!((!a || !b) && !c)) {}"],
    ["if (a < 1 ¦|| !b) {}", "if (!(!(a < 1) && b)) {}"],
    ["if (a // first\n  ¦&& b) {}", "if (!(!a // first\n  || !b)) {}"],
  ])("negates %s from the outside", (code, expected) => {
    expect(rewritten(code)).toBe(expected);
  });

  it.each([
    ["if (!(a ¦&& b)) {}", "if (!a || !b) {}"],
    ["if (¦!(a && b)) {}", "if (!a || !b) {}"],
    ["if (!¦(!a || b === 1)) {}", "if (a && b !== 1) {}"],
    ["if (!(\n  a ¦&&\n  b\n)) {}", "if (!a ||\n  !b) {}"],
    ["if (!!(a ¦&& b)) {}", "if (!(!a || !b)) {}"],
    ["if ((!(a ¦&& b))) {}", "if ((!a || !b)) {}"],
  ])("removes the negation of %s", (code, expected) => {
    expect(rewritten(code)).toBe(expected);
  });

  it("keeps parentheses where the new operator binds looser than what is around it", () => {
    expect(rewritten("if (!(a ¦&& b) && c) {}")).toBe("if ((!a || !b) && c) {}");
    expect(rewritten("if (c && !(a ¦|| b)) {}")).toBe("if (c && !a && !b) {}");
    expect(rewritten("if (c || !(a ¦|| b)) {}")).toBe("if (c || !a && !b) {}");
    expect(rewritten("if (c || !(a ¦&& b)) {}")).toBe("if (c || !a || !b) {}");
    expect(rewritten("x = c ?? !(a ¦&& b);")).toBe("x = c ?? (!a || !b);");
    expect(rewritten("x = !(a ¦&& b) === c;")).toBe("x = (!a || !b) === c;");
    expect(rewritten("x = !(a ¦&& b) as boolean;")).toBe("x = (!a || !b) as boolean;");
  });

  it("works in every kind of condition", () => {
    expect(rewritten("while (a ¦&& b) {}")).toBe("while (!(!a || !b)) {}");
    expect(rewritten("do {} while (a ¦&& b);")).toBe("do {} while (!(!a || !b));");
    expect(rewritten("for (; a ¦&& b;) {}")).toBe("for (; !(!a || !b);) {}");
    expect(rewritten("for (let i = 0; a ¦&& b; i++) {}")).toBe("for (let i = 0; !(!a || !b); i++) {}");
    expect(rewritten("x = a ¦&& b ? c : d;")).toBe("x = !(!a || !b) ? c : d;");
  });

  it("is offered for a value only when the value stays the same", () => {
    expect(rewritten("const x = a > 1 ¦&& b === 2;")).toBe("const x = !(!(a > 1) || b !== 2);");
    expect(rewritten("f((a in b) ¦|| !c, d);")).toBe("f(!(!(a in b) && c), d);");
    expect(rewritten("const x = !(a ¦&& b);")).toBe("const x = !a || !b;");
    expect(rewritten("const f = (x) => !(x.a ¦|| x.b);")).toBe("const f = (x) => !x.a && !x.b;");
    expect(rewritten("const x = !(!!a ¦&& b);")).toBe("const x = !a || !b;");
    for (const code of [
      "const x = a ¦&& b;",
      "const x = a > 1 ¦&& b;",
      "f(a ¦|| {});",
      // `a || !b` may be something else than a boolean.
      "const x = !(!a ¦&& b);",
      "const x = !(b ¦|| (c && !a));",
      "const x = c ? a ¦&& b : d;",
      "for (a ¦&& b; ; ) {}",
      "for (; ; a ¦&& b) {}",
      "if (f(a ¦&& b)) {}",
      "const x = <p>{a ¦&& <b />}</p>;",
    ])
      expect(rewritten(code), code).toBeNull();
  });

  it("keeps a keyword apart from the expression", () => {
    expect(rewritten("function f() { return!(!!!a ¦&& b === 1) }")).toBe("function f() { return !!a || b !== 1 }");
    expect(rewritten("function f() { return!(!(a in b) ¦&& c) }")).toBe("function f() { return (a in b) || !c }");
    expect(rewritten("function f() { return !(\n  a ¦&& b\n); }")).toBe("function f() { return !a || !b; }");
  });

  it("keeps parentheses around a comment that would end a `return`", () => {
    expect(rewritten("function f() { return !(! // why\n (a in b) ¦&& c); }")).toBe(
      "function f() { return (// why\n (a in b) || !c); }",
    );
  });

  it("is offered only on the operator and the negation", () => {
    for (const code of [
      "if (¦a && b) {}",
      "if (a && b¦) {}",
      "if (a¦ && b) {}",
      "if (a ¦&&¦ b) {}",
      "if (¦!a && b) {}",
    ])
      expect(rewritten(code), code).toBeNull();
    for (const code of ["x = a ¦?? b;", "x = a ¦? b : c;", "if (a ¦=== b) {}", "x = a ¦& b;"])
      expect(rewritten(code), code).toBeNull();
  });

  it("is not offered with a comment beside the parentheses, on broken code or in a read-only file", () => {
    for (const code of [
      "if (!(a ¦&& b /* why */)) {}",
      "if (!( // why\n  a ¦&& b)) {}",
      "if (a ¦&& ) {}",
      "if (¦!()) {}",
      "x = ¦!(",
      "x = ¦!(/* a */",
    ])
      expect(rewritten(code), code).toBeNull();
    expect(actionOf(mount("if (a ¦&& b) {}", true))).toBeUndefined();
  });

  it("is not offered where the grammar groups the expression differently than the language", () => {
    for (const code of [
      "if (new A ¦&& b) {}",
      "if (<boolean>a ¦&& b) {}",
      "if (c || i < n && x > (y) ¦|| b) {}",
      // Without semicolons, the second line is read as `lim!(busy)`.
      "const big = a > lim\n!(busy) ¦&& !stop",
      "function* f() { if (yield a ¦&& b) {} }",
      "function* f() { if (yield x && (a ¦&& b)) {} }",
    ])
      expect(rewritten(code, false), code).toBeNull();
  });

  it("names the operators and keeps the caret in the expression", () => {
    const view = mount("if (!(a && b)) {}".replace("&&", "¦&&"));
    const action = actionOf(view)!;
    expect(action.label).toBe("Replace '&&' with '||'");
    void action.run();
    expect(view.state.selection.main.head).toBe("if (!a |".length);
    expect(actionOf(mount("if (a ¦|| b) {}"))!.label).toBe("Replace '||' with '&&'");
  });

  it("does nothing when the expression is gone by the time it runs", () => {
    const view = mount("if (a ¦&& b) {}");
    const action = actionOf(view)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x();" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("x();");
  });
});

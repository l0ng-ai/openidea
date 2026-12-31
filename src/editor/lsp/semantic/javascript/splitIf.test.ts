import { afterEach, describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";

const SPLIT = "Split into 2 'if' statements";
const JOIN = "Join two 'if' statements";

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

const actionOf = (view: EditorView, label: string) =>
  (languageSemantics("typescript")?.intentions?.(view) ?? []).find((i) => i.label === label);

/** The code after the action at `¦`, or null when it isn't offered. */
function run(label: string, marked: string, jsx = true): string | null {
  const view = mount(marked, false, jsx);
  const action = actionOf(view, label);
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

const split = (marked: string, jsx?: boolean) => run(SPLIT, marked, jsx);
const join = (marked: string, jsx?: boolean) => run(JOIN, marked, jsx);

describe("Split into 2 'if' statements", () => {
  it("nests the right operand of && and indents the body", () => {
    expect(split("  if (a &¦& b) {\n    x();\n\n    y();\n  }\n  z();")).toBe(
      "  if (a) {\n    if (b) {\n      x();\n\n      y();\n    }\n  }\n  z();",
    );
    expect(split("if (a &¦& b) x()\nz()")).toBe("if (a) {\n  if (b) x()\n}\nz()");
    expect(split("if (a &¦& b)\n  x();")).toBe("if (a) {\n  if (b)\n    x();\n}");
  });

  it("gives || an else if with a copy of the body, before the else there is", () => {
    expect(split("if (a |¦| b) {\n  x();\n} else {\n  y();\n}")).toBe(
      "if (a) {\n  x();\n} else if (b) {\n  x();\n} else {\n  y();\n}",
    );
    expect(split("if (a |¦| b)\n{\n  x();\n}")).toBe("if (a)\n{\n  x();\n}\nelse if (b)\n{\n  x();\n}");
  });

  it("puts an unbraced body of || in braces, so that no else changes its if", () => {
    expect(split("if (a |¦| b) x()\nelse y()")).toBe("if (a) {\n  x()\n} else if (b) {\n  x()\n}\nelse y()");
    expect(split("if (a |¦| b)\n  if (c) x();")).toBe("if (a) {\n  if (c) x();\n} else if (b) {\n  if (c) x();\n}");
  });

  it("splits a chain at the caret, and only at its own operators", () => {
    expect(split("if (a && b &¦& c) {}")).toBe("if (a && b) {\n  if (c) {}\n}");
    expect(split("if (a &¦& b && c) {}")).toBe("if (a) {\n  if (b && c) {}\n}");
    expect(split("if (a |¦| b && c) {}")).toBe("if (a) {} else if (b && c) {}");
    expect(split("if (a &¦& (b || c)) {}")).toBe("if (a) {\n  if (b || c) {}\n}");
    for (const condition of [
      "a || b &¦& c",
      "a && (b |¦| c)",
      "!(a &¦& b)",
      "f(a &¦& b)",
      "a &¦& b ? c : d",
      "a ?¦? b",
    ])
      expect(split(`if (${condition}) {}`), condition).toBeNull();
  });

  it("drops the line breaks and parentheses around the whole condition", () => {
    expect(split("if (\n  a &&\n  b &¦&\n  f(\n    c,\n  )\n) {\n  x();\n}")).toBe(
      "if (a &&\n  b) {\n  if (f(\n      c,\n    )) {\n    x();\n  }\n}",
    );
    expect(split("if(((a &¦& b))){}")).toBe("if(a) {\n  if (b){}\n}");
  });

  it("splits an else if", () => {
    expect(split("if (p) {\n  o();\n} else if (a &¦& b) {\n  x();\n}")).toBe(
      "if (p) {\n  o();\n} else if (a) {\n  if (b) {\n    x();\n  }\n}",
    );
  });

  it("leaves the lines of a template string alone", () => {
    expect(split("if (a &¦& b) {\n  x(`\n  one\n`);\n}")).toBe("if (a) {\n  if (b) {\n    x(`\n  one\n`);\n  }\n}");
  });

  it("keeps comments, or isn't offered when one has no place to go", () => {
    expect(split("if (a &¦& b) { // why\n  x();\n} // end")).toBe(
      "if (a) {\n  if (b) { // why\n    x();\n  }\n} // end",
    );
    expect(split("if (a &¦& b /* 1 */ && c) {}")).toBe("if (a) {\n  if (b /* 1 */ && c) {}\n}");
    for (const code of [
      "if (a // one\n  &¦& b) {}",
      "if (a &¦& /* two */ b) {}",
      "if (/* 0 */ a &¦& b) {}",
      "if (a &¦& b) /* 3 */ {}",
      "if (a |¦| b) // 4\n  x();",
    ])
      expect(split(code), code).toBeNull();
  });

  it("is not offered on && with an else, off the operator, on broken code or in a read-only file", () => {
    for (const code of [
      "if (a &¦& b) {} else {}",
      "i¦f (a && b) {}",
      "if (a¦ && b) {}",
      "if (a ¦&¦& b) {}",
      "if (a &¦& ) {}",
      "if (a &¦& b) { x( }",
      "while (a &¦& b) {}",
    ])
      expect(split(code), code).toBeNull();
    expect(actionOf(mount("if (a &¦& b) {}", true), SPLIT)).toBeUndefined();
    expect(split("if (new A &¦& b) {}")).toBeNull();
    expect(split("if (<any>a &¦& b) {}", false)).toBeNull();
  });
});

describe("Join two 'if' statements", () => {
  const nested = "if (a) {\n  if (b) {\n    x();\n\n    y();\n  }\n}\nz();";
  const joined = "if (a && b) {\n  x();\n\n  y();\n}\nz();";

  it("joins from the keyword or the condition of either if", () => {
    for (const [at, text] of [
      [0, "if (a)"],
      [nested.indexOf("if (b)"), "if (b)"],
    ] as const)
      for (const offset of [0, 1, 4, text.length])
        expect(join(`${nested.slice(0, at + offset)}¦${nested.slice(at + offset)}`), `${text} ${offset}`).toBe(joined);
    expect(join(nested.replace("x()", "x¦()"))).toBeNull();
  });

  it("joins three ifs two at a time", () => {
    const code = "if (a) {\n  if (b) {\n    if (c) {\n      x();\n    }\n  }\n}";
    expect(join(code.replace("if (a", "¦if (a"))).toBe("if (a && b) {\n  if (c) {\n    x();\n  }\n}");
    expect(join(code.replace("if (b", "¦if (b"))).toBe("if (a) {\n  if (b && c) {\n    x();\n  }\n}");
    expect(join(code.replace("if (c", "¦if (c"))).toBe("if (a) {\n  if (b && c) {\n    x();\n  }\n}");
  });

  it("keeps the parentheses that && needs", () => {
    for (const [a, b, condition] of [
      ["a || b", "c || d", "(a || b) && (c || d)"],
      ["a && b", "c && d", "a && b && c && d"],
      ["a ?? b", "!c", "(a ?? b) && !c"],
      ["x = f()", "(y, z)", "(x = f()) && (y, z)"],
      ["a ? b : c", "d === 1", "(a ? b : c) && d === 1"],
      ["(a || b)", "((c))", "(a || b) && c"],
    ])
      expect(join(`¦if (${a}) { if (${b}) { x(); } }`)).toBe(`if (${condition}) { x(); }`);
  });

  it("joins ifs without braces", () => {
    expect(join("¦if (a) if (b) x();")).toBe("if (a && b) x();");
    expect(join("¦if (a)\n  if (b)\n    x();\nz();")).toBe("if (a && b)\n  x();\nz();");
  });

  it("ends an unbraced statement when the next line could continue it", () => {
    expect(join("¦if (a) { if (b) x() }\nz()")).toBe("if (a && b) x()\nz()");
    expect(join("¦if (a) { if (b) x() }\n(y)")).toBe("if (a && b) x();\n(y)");
    expect(join("¦if (a) { if (b) x = {} } z()")).toBe("if (a && b) x = {}; z()");
    expect(join("¦if (a) { if (b) for (;;) x() } // z")).toBe("if (a && b) for (;;) x(); // z");
    expect(join("do ¦if (a) { if (b) x() } while (c)")).toBe("do if (a && b) x(); while (c)");
  });

  it("adds no ; after a body that ends with a block", () => {
    for (const body of [
      "for (const x of xs) { f(x); }",
      "while (c) { x(); }",
      "switch (c) {}",
      "try {} finally {}",
      "if (c) {} else {}",
      "do {} while (c)",
      "l: for (;;) {}",
    ]) {
      expect(join(`¦if (a) { if (b) ${body} } // z`), body).toBe(`if (a && b) ${body} // z`);
      expect(join(`do ¦if (a) { if (b) ${body} } while (d)`), body).toBe(`do if (a && b) ${body} while (d)`);
    }
  });

  it("leaves the lines of a template string alone", () => {
    expect(join("¦if (a) {\n  if (b) {\n    x(`\n    one\n`);\n  }\n}")).toBe("if (a && b) {\n  x(`\n    one\n`);\n}");
  });

  it("keeps the comments in the body, and isn't offered when another would get lost", () => {
    expect(join("¦if (a) {\n  if (b) { // why\n    x();\n  }\n}")).toBe("if (a && b) { // why\n  x();\n}");
    for (const code of [
      "¦if (a) { // one\n  if (b) {}\n}",
      "¦if (a) {\n  if (b) {} // two\n}",
      "¦if (a) {\n  if (b /* 3 */) {}\n}",
      "¦if (a) // 4\n  if (b) {}",
    ])
      expect(join(code), code).toBeNull();
  });

  it("is not offered with an else, another statement, broken code or in a read-only file", () => {
    for (const code of [
      "¦if (a) { if (b) {} } else {}",
      "¦if (a) { if (b) {} else {} }",
      "¦if (a) if (b) {} else {}",
      "¦if (a) { if (b) {} x(); }",
      "¦if (a) { let c; if (c) {} }",
      "¦if (a) { while (b) {} }",
      "¦if (a) {}",
      "¦if (a) { if (b) { x( } }",
      "¦if (new A) { if (b) {} }",
      "if (p) { if (¦b) {} } else {}",
    ])
      expect(join(code), code).toBeNull();
    expect(actionOf(mount("¦if (a) { if (b) {} }", true), JOIN)).toBeUndefined();
  });

  it("does nothing when the statement is gone by the time it runs", () => {
    const view = mount("¦if (a) { if (b) {} }");
    const action = actionOf(view, JOIN)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x();" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("x();");
  });
});

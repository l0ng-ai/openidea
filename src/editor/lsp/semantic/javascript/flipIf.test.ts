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

const flipOf = (view: EditorView) =>
  (languageSemantics("typescript")?.intentions?.(view) ?? []).find((i) => i.id === "javascript.flipIf");

/** The code after the action at `¦`, or null when it isn't offered. */
function flipped(marked: string, jsx = true): string | null {
  const view = mount(marked, false, jsx);
  const action = flipOf(view);
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

/** The condition that `condition` turns into. */
function opposite(condition: string) {
  const out = flipped(`¦if (${condition}) { a(); } else { b(); }`);
  if (out === null) return null;
  const [, negated] = /^if \(([^]*)\) \{ b\(\); \} else \{ a\(\); \}$/.exec(out) ?? [];
  expect(negated, out).toBeDefined();
  return negated;
}

describe("Flip 'if-else'", () => {
  it("swaps the branches with the comments in them", () => {
    expect(flipped("¦if (ok) { // yes\n  a();\n} else {\n  b();\n}\n// then\nc();")).toBe(
      "if (!ok) {\n  b();\n} else { // yes\n  a();\n}\n// then\nc();",
    );
  });

  it.each([
    ["ok", "!ok"],
    ["!ok", "ok"],
    ["!!ok", "!ok"],
    ["!(a < b)", "a < b"],
    ["!(a, b)", "a, b"],
    ["true", "false"],
    ["a === b", "a !== b"],
    ["a != null", "a == null"],
    ["a < b", "!(a < b)"],
    ["a instanceof B", "!(a instanceof B)"],
    ["a = next()", "!(a = next())"],
    ["a ?? b", "!(a ?? b)"],
    ["await load()", "!await load()"],
    ["typeof a", "!(typeof a)"],
    ["a as boolean", "!(a as boolean)"],
    ["user?.names[0]", "!user?.names[0]"],
    ["(a === b)", "(a !== b)"],
  ])("negates %s", (condition, expected) => {
    expect(opposite(condition)).toBe(expected);
  });

  it.each([
    ["a && !b", "!a || b"],
    ["a || b || c", "!a && !b && !c"],
    ["a && b || c", "(!a || !b) && !c"],
    ["a || b && c", "!a && (!b || !c)"],
    ["(a || b) && c", "(!a && !b) || !c"],
    ["!(a ?? b) && c", "(a ?? b) || !c"],
    ["!(a = b) || c", "(a = b) && !c"],
    ["a // first\n  && b // second\n", "!a // first\n  || !b // second\n"],
    ["!(a // why\n)", "(a // why\n)"],
  ])("applies De Morgan's laws to %s", (condition, expected) => {
    expect(opposite(condition)).toBe(expected);
  });

  it("puts an else-if into braces and leaves the lines of its template strings alone", () => {
    expect(
      flipped("  ¦if (a) {\n    x();\n  } else if (b) {\n    y(`1\n  2`);\n\n    z();\n  } else {\n    w();\n  }"),
    ).toBe(
      "  if (!a) {\n    if (b) {\n      y(`1\n  2`);\n\n      z();\n    } else {\n      w();\n    }\n  } else {\n    x();\n  }",
    );
  });

  it("leaves the lines of a JSX attribute alone", () => {
    expect(flipped('¦if (a) {\n} else if (b) {\n  x = <p title="1\n  2" />;\n}')).toBe(
      'if (!a) {\n  if (b) {\n    x = <p title="1\n  2" />;\n  }\n} else {\n}',
    );
  });

  it("is not offered when a comment next to a branch would end up at the other one", () => {
    for (const code of [
      "¦if (a) return 1; // cached\nelse return 2;",
      "¦if (a) return 1;\nelse return 2; // computed",
      "¦if (a) {\n}\n// otherwise\nelse {\n}",
      "¦if (a)\n  // @ts-expect-error\n  x();\nelse y();",
    ])
      expect(flipped(code), code).toBeNull();
  });

  it("flips an else-if on its own", () => {
    expect(flipped("if (a) {\n  x();\n} else if (¦b) {\n  y();\n} else {\n  z();\n}")).toBe(
      "if (a) {\n  x();\n} else if (!b) {\n  z();\n} else {\n  y();\n}",
    );
  });

  it("keeps an if without else from taking the else of the flipped one", () => {
    expect(flipped("¦if (a) x();\nelse for (const i of s) if (i) y();")).toBe(
      "if (!a) {\n  for (const i of s) if (i) y();\n}\nelse x();",
    );
  });

  it("indents a wrapped statement that was already on its own line once", () => {
    expect(flipped("¦if (a) x();\nelse\n  for (const i of s) {\n    y(i);\n  }")).toBe(
      "if (!a) {\n  for (const i of s) {\n    y(i);\n  }\n}\nelse\n  x();",
    );
  });

  it("keeps `else` apart from the statement moved behind it", () => {
    expect(flipped("¦if(a)return 1;else{ return 2; }")).toBe("if(!a){ return 2; }else return 1;");
  });

  it("flips branches without braces", () => {
    expect(flipped("¦if (a)\n  return 1;\nelse\n  return 2;")).toBe("if (!a)\n  return 2;\nelse\n  return 1;");
    expect(flipped("¦if (a)\n  x();\nelse {\n  y();\n}")).toBe("if (!a) {\n  y();\n}\nelse x();");
    expect(flipped("¦if (a)\n{\n  x();\n}\nelse\n{\n  y();\n}")).toBe("if (!a)\n{\n  y();\n}\nelse\n{\n  x();\n}");
  });

  it("adds a semicolon only where the code needs one", () => {
    expect(flipped("¦if (a) { x() } else y()")).toBe("if (!a) y(); else { x() }");
    expect(flipped("¦if (a) x()\nelse { y() }\n[1].map(z)")).toBe("if (!a) { y() }\nelse x();\n[1].map(z)");
    expect(flipped("¦if (a) x()\nelse { y() }\nz()")).toBe("if (!a) { y() }\nelse x()\nz()");
  });

  it("is offered from the keyword to the end of the condition", () => {
    for (const code of ["if¦ (a) {} else {}", "if (a¦) {} else {}", "if (a)¦ {} else {}", "if (a)¦{} else {}"])
      expect(flipped(code), code).not.toBeNull();
    for (const code of [
      "if (a) {¦} else {}",
      "if (a) {} else¦ {}",
      "if (a) { x¦(); } else {}",
      "if (list.some((i) => { return i¦; })) {} else {}",
      "if (¦a¦) {} else {}",
    ])
      expect(flipped(code), code).toBeNull();
  });

  it("is not offered without an else, on broken code or in a read-only file", () => {
    for (const code of ["¦if (a) {}", "¦if (a {} else {}", "¦if () {} else {}", "¦if (a) { x( } else {}"])
      expect(flipped(code), code).toBeNull();
    expect(flipOf(mount("¦if (a) {} else {}", true))).toBeUndefined();
  });

  it("is not offered where the grammar groups the condition differently than the language", () => {
    // Read as `new (A && b)`, `<boolean>(b || c)` and calls with type arguments.
    for (const condition of [
      "new A && b || c",
      "a && <boolean>b || c",
      "i < s.length && x > (y + 1)",
      "a < b || c > (d)",
      "x || a<b && c>[0]",
      "x < lo | x > (hi)",
      "a < b && c > (d) || !e",
      "new A || new B()",
    ])
      expect(flipped(`¦if (${condition}) {} else {}`, false), condition).toBeNull();
    expect(flipped("function* f() { ¦if (yield a === b) {} else {} }")).toBeNull();
    expect(flipped("function* f() { ¦if ((yield a) && b) { x = yield a + b; } else {} }")).toBe(
      "function* f() { if (!(yield a) || !b) {} else { x = yield a + b; } }",
    );
    expect(opposite("is<A>(x) && new A()")).toBe("!is<A>(x) || !(new A())");
    expect(opposite("i < n && x > y")).toBe("!(i < n) || !(x > y)");
  });

  it("keeps the caret in the condition", () => {
    const view = mount("if (a && b¦) {} else {}");
    void flipOf(view)!.run();
    expect(view.state.selection.main.head).toBe("if (a && b".length);
    const end = mount("if (!(a))¦ {} else {}");
    void flipOf(end)!.run();
    expect(end.state.selection.main.head).toBe("if (a)".length);
  });

  it("does nothing when the statement is gone by the time it runs", () => {
    const view = mount("¦if (a) {} else {}");
    const action = flipOf(view)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x();" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("x();");
  });
});

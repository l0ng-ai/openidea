import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import "./index";

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, readOnly = false) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly };
  const anchor = parts[0]!.length;
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
    extensions: [python, lspDoc.of(ctx)],
  });
  const view = new EditorView({ state: completedSyntaxState(state) });
  views.push(view);
  return view;
}

const actionOf = (view: EditorView) =>
  (languageSemantics("python")?.intentions?.(view) ?? []).find((i) => i.id === "python.deMorgan");

/** The code after the action at `¦`, or null when it isn't offered. */
function rewritten(marked: string): string | null {
  const view = mount(marked);
  const action = actionOf(view);
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

describe("De Morgan's laws in Python", () => {
  it.each([
    ["if a ¦and b: pass", "if not (not a or not b): pass"],
    ["if a or¦ b: pass", "if not (not a and not b): pass"],
    ["if a and b ¦and c: pass", "if not (not a or not b or not c): pass"],
    ["if a ¦and b or c: pass", "if not (not a or not b) or c: pass"],
    ["if a and b ¦or c: pass", "if not ((not a or not b) and not c): pass"],
    ["if a ¦and (b or c): pass", "if not (not a or (not b and not c)): pass"],
    ["if not a ¦and b: pass", "if not (a or not b): pass"],
    ["if a and not b ¦or c: pass", "if not ((not a or b) and not c): pass"],
    ["if a ¦or not b and c: pass", "if not (not a and (b or not c)): pass"],
  ])("negates %s from the outside", (code, expected) => {
    expect(rewritten(code)).toBe(expected);
  });

  it.each([
    ["if not (a ¦and b): pass", "if not a or not b: pass"],
    ["if ¦not (a and b): pass", "if not a or not b: pass"],
    ["if not¦ (not a or b == 1): pass", "if a and b != 1: pass"],
    ["if not ( a ¦or b ): pass", "if not a and not b: pass"],
    ["if not (a ¦and b) and c: pass", "if (not a or not b) and c: pass"],
    ["if c and not (a ¦or b): pass", "if c and not a and not b: pass"],
    ["if c or not (a ¦and b): pass", "if c or not a or not b: pass"],
    ["if not not (a ¦and b): pass", "if not (not a or not b): pass"],
  ])("removes the negation of %s", (code, expected) => {
    expect(rewritten(code)).toBe(expected);
  });

  it.each([
    ["a == 1", "a != 1"],
    ["a != 1", "a == 1"],
    ["a is None", "a is not None"],
    ["a is  not None", "a is None"],
    ["a in b", "a not in b"],
    ["a not in b", "a in b"],
    ["(a == 1)", "(a != 1)"],
    // Not `a >= 1`: neither holds for NaN, or for sets that don't contain each other.
    ["a < 1", "not a < 1"],
    ["a == b == c", "not a == b == c"],
    ["a < b in c", "not a < b in c"],
    ["a + 1", "not a + 1"],
    ["f(a, b and c)", "not f(a, b and c)"],
    ["(b if c else d)", "not (b if c else d)"],
    ["(y := f())", "not (y := f())"],
  ])("negates the operand %s", (operand, expected) => {
    expect(rewritten(`if x ¦and ${operand}: pass`)).toBe(`if not (not x or ${expected}): pass`);
  });

  it("works in every kind of condition", () => {
    expect(rewritten("if x: pass\nelif a ¦and b: pass")).toBe("if x: pass\nelif not (not a or not b): pass");
    expect(rewritten("while a ¦and b: pass")).toBe("while not (not a or not b): pass");
    expect(rewritten("assert a ¦and b, m")).toBe("assert not (not a or not b), m");
    expect(rewritten("x = c if a ¦and b else d")).toBe("x = c if not (not a or not b) else d");
    expect(rewritten("x = [i for i in y if i ¦and b]")).toBe("x = [i for i in y if not (not i or not b)]");
    expect(rewritten("match x:\n  case 1 if a ¦and b: pass")).toBe("match x:\n  case 1 if not (not a or not b): pass");
  });

  it("is offered for a value only when the value stays the same", () => {
    expect(rewritten("x = a > 1 ¦and b is None")).toBe("x = not (not a > 1 or b is not None)");
    expect(rewritten("x = not (a ¦and b == 2)")).toBe("x = not a or b != 2");
    expect(rewritten("x = not (a ¦and b)")).toBe("x = not a or not b");
    expect(rewritten("x = not (not (a in b) ¦and c)")).toBe("x = (a in b) or not c");
    expect(rewritten("f(k=not a ¦or True)")).toBe("f(k=not (a and not True))");
    for (const code of [
      "x = a ¦and b",
      "x = a > 1 ¦and b",
      // `b == 2` is an array for a NumPy array `b`, and `not` can't be applied to that.
      "x = a is None ¦and b == 2",
      "x = a is None ¦and (c or b == 2)",
      "x = a ¦or {}",
      // `a or not b` may be something else than a boolean.
      "x = not (not a ¦and b)",
      "x = a ¦and b if c else d",
      "assert c, a ¦or b",
      "x = [i ¦and b for i in y]",
      "if f(a ¦and b): pass",
      "if (a ¦and b) == c: pass",
    ])
      expect(rewritten(code), code).toBeNull();
  });

  it("keeps line breaks and comments", () => {
    expect(rewritten("if (\n    a  # first\n    ¦and b\n): pass")).toBe(
      "if (\n    not (not a  # first\n    or not b)\n): pass",
    );
    expect(rewritten("x = not (\n    a ¦and\n    b\n)")).toBe("x = (\n    not a or\n    not b\n)");
    expect(rewritten("if a ¦and \\\n    b: pass")).toBe("if not (not a or \\\n    not b): pass");
    expect(rewritten("if (not (a ¦and b # why\n)): pass")).toBe("if ((not a or not b # why\n)): pass");
  });

  it("keeps words apart", () => {
    expect(rewritten("if(a)¦and(b): pass")).toBe("if not (not (a)or not (b)): pass");
    expect(rewritten("if(a[0])¦and[b]: pass")).toBe("if not (not (a[0])or not [b]): pass");
    expect(rewritten("x = not(a ¦and b)if c else d")).toBe("x = not a or not b if c else d");
    expect(rewritten("if a==1 ¦and b in(c): pass")).toBe("if not (a!=1 or b not in(c)): pass");
  });

  it("keeps a brace in an f-string from being escaped", () => {
    expect(rewritten('x = f"{not ({1} == a ¦and b)}"')).toBe('x = f"{({1} != a or not b)}"');
    expect(rewritten('x = f"{not (a ¦and b)}"')).toBe('x = f"{not a or not b}"');
  });

  it("is offered only on the operator and the negation of parentheses", () => {
    for (const code of [
      "if ¦a and b: pass",
      "if a and b¦: pass",
      "if a ¦and¦ b: pass",
      "if ¦not a and b: pass",
      "if a ¦is not b: pass",
      "if ¦not (a): pass",
      "x = c ¦if a and b else d",
    ])
      expect(rewritten(code), code).toBeNull();
  });

  it("is not offered on broken code or in a read-only file", () => {
    for (const code of ["if a ¦and : pass", "if ¦not (): pass", "x = ¦not (", "x = a == 1 ¦and lambda: b"])
      expect(rewritten(code), code).toBeNull();
    expect(actionOf(mount("if a ¦and b: pass", true))).toBeUndefined();
  });

  it("names the operators and keeps the caret on the operator", () => {
    const view = mount("if not (a ¦and b): pass");
    const action = actionOf(view)!;
    expect(action.label).toBe("Replace 'and' with 'or'");
    void action.run();
    expect(view.state.selection.main.head).toBe("if not a ".length);
    expect(actionOf(mount("if a ¦or b: pass"))!.label).toBe("Replace 'or' with 'and'");
  });

  it("does nothing when the expression is gone by the time it runs", () => {
    const view = mount("if a ¦and b: pass");
    const action = actionOf(view)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x()" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("x()");
  });
});

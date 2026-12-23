import { afterEach, describe, expect, it } from "vitest";
import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import "./index";

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** `marked` with the caret at `|`. */
function mount(marked: string, context: EditorDocContext = ctx, unit = "    ") {
  const anchor = marked.indexOf("|");
  const state = completedSyntaxState(
    EditorState.create({
      doc: marked.slice(0, anchor) + marked.slice(anchor + 1),
      selection: { anchor },
      extensions: [python, lspDoc.of(context), indentUnit.of(unit)],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

const intentionOf = (view: EditorView) =>
  languageSemantics("python")!.intentions!(view).find(({ id }) => id === "python.conditionalToIf");

/** The text after the intention, with the caret at `|`; null when it isn't offered. */
function transform(marked: string, unit?: string): string | null {
  const view = mount(marked, ctx, unit);
  const intention = intentionOf(view);
  if (!intention) return null;
  intention.run();
  const text = view.state.doc.toString();
  const { head } = view.state.selection.main;
  return text.slice(0, head) + "|" + text.slice(head);
}

describe("Transform conditional expression into if/else statement", () => {
  it("rewrites an assignment and a return", () => {
    expect(intentionOf(mount("x = a |if c else b"))!.label).toBe(
      "Transform conditional expression into if/else statement",
    );
    expect(transform("x = a |if c else b\ny = 1\n")).toBe("|if c:\n    x = a\nelse:\n    x = b\ny = 1\n");
    expect(transform("def f(c):\n    return 1 if c else |2\n")).toBe(
      "def f(c):\n    |if c:\n        return 1\n    else:\n        return 2\n",
    );
  });

  it("keeps the indentation style", () => {
    expect(transform("def f(c):\n\treturn 1 |if c else 2\n", "\t")).toBe(
      "def f(c):\n\t|if c:\n\t\treturn 1\n\telse:\n\t\treturn 2\n",
    );
  });

  it("repeats every target of the assignment", () => {
    expect(transform("a = self.b[0] = 1 |if c else 2")).toBe(
      "|if c:\n    a = self.b[0] = 1\nelse:\n    a = self.b[0] = 2",
    );
    expect(transform("a, b = p |if c else q")).toBe("|if c:\n    a, b = p\nelse:\n    a, b = q");
  });

  it("declares an annotated variable once, before the branches", () => {
    expect(transform("class A:\n    x: int = 1 |if c else 2\n")).toBe(
      "class A:\n    x: int\n    |if c:\n        x = 1\n    else:\n        x = 2\n",
    );
    expect(transform("self.x: int = 1 |if c else 2")).toBe(
      "self.x: int\n|if c:\n    self.x = 1\nelse:\n    self.x = 2",
    );
    expect(transform("x \\\n  : int = 1 |if c else 2")).toBe("x \\\n  : int\n|if c:\n    x = 1\nelse:\n    x = 2");
    expect(transform("rows[next(i)]: int = 1 |if c else 2")).toBeNull();
    expect(transform("f().x: int = 1 |if c else 2")).toBeNull();
    expect(transform("x: Final[int] = 1 |if c else 2")).toBeNull();
    expect(transform("X: TypeAlias = int |if c else str")).toBeNull();
  });

  it("leaves a nested conditional in its branch", () => {
    expect(transform("x = 1 if a else 2 |if b else 3")).toBe("|if a:\n    x = 1\nelse:\n    x = 2 if b else 3");
    expect(transform("x = (1 |if a else 2) if b else 3")).toBe("|if b:\n    x = (1 if a else 2)\nelse:\n    x = 3");
  });

  it("drops the parentheses around the conditional and keeps those an operand needs", () => {
    expect(transform("return_ = (\n    f(\n        1,\n    )\n    |if c\n    else g[\n        0\n    ]\n)\n")).toBe(
      "|if c:\n    return_ = f(\n        1,\n    )\nelse:\n    return_ = g[\n        0\n    ]\n",
    );
    expect(transform("x = (\n    a +\n    b\n    |if c\n    and d\n    else 'p'\n    'q'\n)")).toBe(
      "|if (c\n    and d):\n    x = (a +\n    b)\nelse:\n    x = ('p'\n    'q')",
    );
    expect(transform('x = ("""a\nb""" |if (n := f()) else n)')).toBe(
      '|if (n := f()):\n    x = """a\nb"""\nelse:\n    x = n',
    );
    expect(transform("def f():\n    return(1 |if c else 2)")).toBe(
      "def f():\n    |if c:\n        return 1\n    else:\n        return 2",
    );
  });

  it("joins a value continued with a backslash", () => {
    expect(transform("x = \\\n    a |if c \\\n    else b\n")).toBe("|if c:\n    x = a\nelse:\n    x = b\n");
  });

  it("keeps comments", () => {
    expect(transform("x = a |if c else b  # why\ny = 1")).toBe("|if c:  # why\n    x = a\nelse:\n    x = b\ny = 1");
    expect(transform("x = f(  # one\n    1) |if c else b")).toBe("|if c:\n    x = f(  # one\n    1)\nelse:\n    x = b");
    expect(transform("x = (\n    a  # one\n    |if c\n    else b  # two\n)")).toBeNull();
  });

  it("is not offered when the conditional is only a part of the value", () => {
    for (const code of [
      "x = f(a |if c else b)",
      "x = a |if c else b, d",
      "x = 1 + (a |if c else b)",
      "x = [a |if c else b]",
      "x = lambda: a |if c else b",
      "x = [i |for i in y if i]",
      "f(a |if c else b)",
      "x += a |if c else b",
      "async def f():\n    x = await (a |if c else b)",
    ])
      expect(transform(code), code).toBeNull();
  });

  it("is not offered when the statement shares its line, or is incomplete", () => {
    for (const code of [
      "if z: x = a |if c else b",
      "y = 1; x = a |if c else b",
      "x = a |if c else b; y = 1",
      "if z: \\\n    x = a |if c else b",
      "y = 1; \\\nx = a |if c else b",
      "x = a |if c else",
      "x = a |if c",
    ])
      expect(transform(code), code).toBeNull();
    expect(transform("# C:\\\nx = a |if c else b")).toBe("# C:\\\n|if c:\n    x = a\nelse:\n    x = b");
  });

  it("needs the caret on the value of an editable Python file", () => {
    expect(transform("|x = a if c else b")).toBeNull();
    expect(transform("x = a if c else b|")).not.toBeNull();
    expect(intentionOf(mount("x = a |if c else b", { ...ctx, readOnly: true }))).toBeUndefined();
    const view = mount("x = a |if c else b");
    view.dispatch({ selection: { anchor: 4, head: 8 } });
    expect(intentionOf(view)).toBeUndefined();
  });

  it("does nothing when the statement has moved since it was listed", () => {
    const view = mount("x = a |if c else b");
    const intention = intentionOf(view)!;
    view.dispatch({ changes: { from: 0, insert: "y = 1\n" } });
    intention.run();
    expect(view.state.doc.toString()).toBe("y = 1\nx = a if c else b");
  });
});

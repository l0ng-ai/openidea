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

const intentionOf = (view: EditorView, id = "python.conditionalToIf") =>
  languageSemantics("python")!.intentions!(view).find((intention) => intention.id === id);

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

/** The text after the `python.ifToConditional` intention, with the caret at `|`; null when it isn't offered. */
function transformIf(marked: string, unit?: string): string | null {
  const view = mount(marked, ctx, unit);
  const intention = intentionOf(view, "python.ifToConditional");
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

describe("Replace if statement with conditional expression", () => {
  it("rewrites an assignment and a return", () => {
    const view = mount("|if c:\n    x = a\nelse:\n    x = b\n");
    const intention = intentionOf(view, "python.ifToConditional");
    expect(intention?.id).toBe("python.ifToConditional");
    expect(intention?.label).toBe("Replace 'if' statement with conditional expression");
    expect(transformIf("|if c:\n    x = a\nelse:\n    x = b\ny = 1\n")).toBe("x = |a if c else b\ny = 1\n");
    expect(transformIf("def f(c):\n    |if c:\n        return a\n    else:\n        return b\n")).toBe(
      "def f(c):\n    return |a if c else b\n",
    );
  });

  it("works with the caret anywhere in the if statement", () => {
    for (const marked of [
      "if |c:\n    x = a\nelse:\n    x = b\n",
      "if c:\n    x = |a\nelse:\n    x = b\n",
      "if c:\n    x = a\nel|se:\n    x = b\n",
      "if c:\n    x = a\nelse:\n    x = b|\n",
    ])
      expect(transformIf(marked), marked).toBe("x = |a if c else b\n");
  });

  it("assigns attributes and subscripts", () => {
    expect(transformIf("|if c:\n    self.x = a\nelse:\n    self.x = b\n")).toBe("self.x = |a if c else b\n");
    expect(transformIf("|if c:\n    d[k] = a\nelse:\n    d[k] = b\n")).toBe("d[k] = |a if c else b\n");
  });

  it("keeps a type annotation on the target", () => {
    expect(transformIf("|if c:\n    x: int = a\nelse:\n    x: int = b\n")).toBe("x: int = |a if c else b\n");
    expect(transformIf("|if c:\n    x: int = a\nelse:\n    x = b\n")).toBe("x: int = |a if c else b\n");
  });

  it("keeps the indentation style and works inside functions and classes", () => {
    expect(transformIf("def f(c):\n\t|if c:\n\t\treturn 1\n\telse:\n\t\treturn 2\n", "\t")).toBe(
      "def f(c):\n\treturn |1 if c else 2\n",
    );
    expect(transformIf("def f(c):\n    |if c:\n        x = a\n    else:\n        x = b\n")).toBe(
      "def f(c):\n    x = |a if c else b\n",
    );
    expect(transformIf("class A:\n    |if c:\n        x = a\n    else:\n        x = b\n")).toBe(
      "class A:\n    x = |a if c else b\n",
    );
  });

  it("keeps the trailing comment of the last branch line", () => {
    expect(transformIf("|if c:\n    x = a\nelse:\n    x = b  # why\ny = 1\n")).toBe(
      "x = |a if c else b  # why\ny = 1\n",
    );
    expect(transformIf("|if c:\n    x = a\nelse:\n    x = b#why")).toBe("x = |a if c else b  #why");
    expect(transformIf("|if c:\n    x = a\nelse:\n    x = b\n# after\ny = 1\n")).toBe(
      "x = |a if c else b\n# after\ny = 1\n",
    );
    expect(transformIf("def f(c):\n    |if c:\n        return a\n    else:\n        return b  # why\n")).toBe(
      "def f(c):\n    return |a if c else b  # why\n",
    );
  });

  it("parenthesizes multi-line operands unless brackets already enclose them", () => {
    expect(transformIf("|if c:\n    x = a + \\\n        b\nelse:\n    x = d\n")).toBe(
      "x = |(a + \\\n        b) if c else d\n",
    );
    expect(transformIf("|if c:\n    x = f(\n        1,\n    )\nelse:\n    x = g(\n        2,\n    )\n")).toBe(
      "x = |f(\n        1,\n    ) if c else g(\n        2,\n    )\n",
    );
    expect(transformIf("|if (a\n        and b):\n    x = 1\nelse:\n    x = 2\n")).toBe(
      "x = |1 if (a\n        and b) else 2\n",
    );
    expect(transformIf("|if a and \\\n        b:\n    x = 1\nelse:\n    x = 2\n")).toBe(
      "x = |1 if (a and \\\n        b) else 2\n",
    );
  });

  it("parenthesizes nested conditional expressions", () => {
    expect(transformIf("|if c:\n    x = a if d else b\nelse:\n    x = e\n")).toBe("x = |(a if d else b) if c else e\n");
    expect(transformIf("|if c:\n    x = a\nelse:\n    x = b if d else e\n")).toBe("x = |a if c else (b if d else e)\n");
    expect(transformIf("|if a if b else c:\n    x = 1\nelse:\n    x = 2\n")).toBe("x = |1 if (a if b else c) else 2\n");
  });

  it("parenthesizes lambdas and named expressions", () => {
    expect(transformIf("|if n := f():\n    x = 1\nelse:\n    x = 2\n")).toBe("x = |1 if (n := f()) else 2\n");
    expect(transformIf("|if c:\n    f = lambda x: x\nelse:\n    f = lambda x: -x\n")).toBe(
      "f = |(lambda x: x) if c else (lambda x: -x)\n",
    );
    expect(transformIf("def g(c):\n    |if c:\n        return lambda: 1\n    else:\n        return lambda: 2\n")).toBe(
      "def g(c):\n    return |(lambda: 1) if c else (lambda: 2)\n",
    );
    expect(transformIf("|if c:\n    x = (y := 1)\nelse:\n    x = (y := 2)\n")).toBe(
      "x = |(y := 1) if c else (y := 2)\n",
    );
  });

  it("is not offered when a branch is not a single assignment or return", () => {
    for (const code of [
      "|if c:\n    pass\nelse:\n    x = b\n",
      "|if c:\n    pass\nelse:\n    pass\n",
      "|if c:\n    x = a\n    y = 2\nelse:\n    x = b\n",
      "|if c:\n    x = a\nelse:\n    x = b\n    y = 2\n",
      "|if c:\n    x = a\n    x = b\nelse:\n    x = c\n",
      "|if c:\n    x = a\nelse:\n    x = b; y = 1\n",
      "|if c:\n    f()\nelse:\n    g()\n",
      "|if c:\n    raise E\nelse:\n    x = b\n",
      "|if c:\n    if d:\n        x = a\nelse:\n    x = b\n",
      "|if c:\n    return a\nelse:\n    x = b\n",
      "|if c:\n    return\nelse:\n    return b\n",
      "|if c:\n    return a, b\nelse:\n    return c, d\n",
      "|if c:\n    x = a, b\nelse:\n    x = c\n",
    ])
      expect(transformIf(code), code).toBeNull();
  });

  it("is not offered for other targets", () => {
    for (const code of [
      "|if c:\n    x += a\nelse:\n    x += b\n",
      "|if c:\n    x = y = a\nelse:\n    x = y = b\n",
      "|if c:\n    x, y = a\nelse:\n    x, y = b\n",
      "|if c:\n    x = a\nelse:\n    y = b\n",
      "|if c:\n    self.x = a\nelse:\n    self.y = b\n",
      "|if c:\n    d[k] = a\nelse:\n    d[j] = b\n",
      "|if c:\n    (x) = a\nelse:\n    (x) = b\n",
      "|if c:\n    x: int = a\nelse:\n    x: str = b\n",
    ])
      expect(transformIf(code), code).toBeNull();
  });

  it("needs a plain if/else with both headers ending their lines", () => {
    for (const code of [
      "|if c:\n    x = a\nelif d:\n    x = b\nelse:\n    x = c\n",
      "|if c:\n    x = a\n",
      "|if c: x = a\nelse: x = b\n",
      "|if c: x = a\nelse:\n    x = b\n",
      "|if c:\n    x = a\nelse: x = b\n",
      "|if c:\n    x = a\nelse:\n    x = b\nelse:\n    x = c\n",
      "|if c:\n    x = a\nelse:\n    x = b\nelif d:\n    x = c\n",
      "|if c:\n    x = a +\nelse:\n    x = b\n",
      "|if c:\n    x = a\nelse:\n",
    ])
      expect(transformIf(code), code).toBeNull();
  });

  it("is not offered when a comment is anywhere else in the statement", () => {
    for (const code of [
      "|if c:  # why\n    x = a\nelse:\n    x = b\n",
      "|if c:\n    # why\n    x = a\nelse:\n    x = b\n",
      "|if c:\n    x = a  # why\nelse:\n    x = b\n",
      "|if c:\n    x = a\nelse:  # why\n    x = b\n",
      "|if c:\n    x = a\nelse:\n    # why\n    x = b\n",
      "|if c:\n    x = (a  # why\n    )\nelse:\n    x = b\n",
      "|if c:\n    x = a\nelse:\n    x = b\n    # why\n",
      "|if c:\n    x = a\nelse:\n    x = b  # why\n    # more\n",
    ])
      expect(transformIf(code), code).toBeNull();
  });

  it("is not offered for conditional expressions or inline if statements", () => {
    for (const code of ["x = a |if c else b\n", "x = [i |for i in y if i]\n", "if z: x = 1 |if c else 2\n"])
      expect(transformIf(code), code).toBeNull();
  });

  it("needs an editable Python file and an empty selection", () => {
    const source = "|if c:\n    x = a\nelse:\n    x = b\n";
    expect(intentionOf(mount(source), "python.ifToConditional")).toBeDefined();
    expect(intentionOf(mount(source, { ...ctx, readOnly: true }), "python.ifToConditional")).toBeUndefined();
    expect(intentionOf(mount(source, { ...ctx, uiMode: "Ruby" }), "python.ifToConditional")).toBeUndefined();
    const view = mount("if c:\n    x = |a\nelse:\n    x = b\n");
    view.dispatch({ selection: { anchor: 4, head: 8 } });
    expect(intentionOf(view, "python.ifToConditional")).toBeUndefined();
  });

  it("does nothing when the statement has moved since it was listed", () => {
    const view = mount("if c:\n    x = |a\nelse:\n    x = b\n");
    const intention = intentionOf(view, "python.ifToConditional")!;
    view.dispatch({ changes: { from: 0, insert: "y = 1\n" } });
    intention.run();
    expect(view.state.doc.toString()).toBe("y = 1\nif c:\n    x = a\nelse:\n    x = b\n");
  });

  it("reverses the conditional expression intention", () => {
    const view = mount("x = a |if c else b");
    intentionOf(view)!.run();
    view.dispatch({ selection: { anchor: 0 } });
    const intention = intentionOf(view, "python.ifToConditional");
    expect(intention).toBeDefined();
    intention!.run();
    expect(view.state.doc.toString()).toBe("x = a if c else b");
  });
});

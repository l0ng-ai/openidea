import { afterEach, describe, expect, it } from "vitest";
import { indentUnit } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import { pythonLambdaIntentions } from "./lambdaToFunction";
import "./index";

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
const views: EditorView[] = [];
const LABEL = "Convert lambda to function";

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** `marked` with the caret at `¦`. */
function mount(marked: string, context: EditorDocContext = ctx, extra: Extension = []) {
  const anchor = marked.indexOf("¦");
  const state = completedSyntaxState(
    EditorState.create({
      doc: marked.replace("¦", ""),
      selection: { anchor },
      extensions: [
        python,
        lspDoc.of(context),
        indentUnit.of("    "),
        EditorState.allowMultipleSelections.of(true),
        extra,
      ],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

const offered = (marked: string, context = ctx) => pythonLambdaIntentions(mount(marked, context)).length > 0;

function run(marked: string, extra?: Extension) {
  const view = mount(marked, ctx, extra);
  const [intention] = pythonLambdaIntentions(view);
  expect(intention?.label).toBe(LABEL);
  intention!.run();
  return view;
}

const convert = (marked: string) => run(marked).state.doc.toString();

describe("a lambda assigned to a name", () => {
  it("becomes a function with that name", () => {
    expect(convert("f = lam¦bda x: x + 1\n")).toBe("def f(x):\n    return x + 1\n");
    expect(convert("f = ¦lambda: 1\n")).toBe("def f():\n    return 1\n");
    expect(convert("f = lambda x: x¦")).toBe("def f(x):\n    return x");
  });

  it("keeps every kind of parameter", () => {
    expect(convert("f = ¦lambda a, *args, b=1, **kw: (a, b)\n")).toBe(
      "def f(a, *args, b=1, **kw):\n    return (a, b)\n",
    );
    expect(convert("f = ¦lambda *, a: a if a else 0\n")).toBe("def f(*, a):\n    return a if a else 0\n");
  });

  it("keeps the indentation and the comment after it", () => {
    expect(convert("class A:\n  g = 1\n  f = ¦lambda self: self.x  # note\n  h = 2\n")).toBe(
      "class A:\n  g = 1\n  def f(self):\n      return self.x  # note\n  h = 2\n",
    );
  });

  it("puts the caret on the name", () => {
    expect(run("a = 1\nf = lambda x: ¦x\n").state.selection.main).toMatchObject({ from: 10, to: 10 });
  });

  it("keeps the assignment when it is more than a name and a lambda", () => {
    const def = "def function():\n    return 1\n";
    expect(convert("a.b = ¦lambda: 1\n")).toBe(`${def}a.b = function\n`);
    expect(convert("a = b = ¦lambda: 1\n")).toBe(`${def}a = b = function\n`);
    expect(convert("a, b = ¦lambda: 1, 2\n")).toBe(`${def}a, b = function, 2\n`);
    expect(convert("a = ¦lambda: 1,\n")).toBe(`${def}a = function,\n`);
    expect(convert("a: Callable[[], int] = ¦lambda: 1\n")).toBe(`${def}a: Callable[[], int] = function\n`);
    expect(convert("a = ¦lambda: 1; b()\n")).toBe(`${def}a = function; b()\n`);
    expect(convert("a = (  # why\n    ¦lambda: 1\n)\n")).toBe(`${def}a = (  # why\n    function\n)\n`);
  });
});

describe("a lambda inside a statement", () => {
  it("becomes a function above the statement", () => {
    expect(convert("def f(users):\n    x()\n    return sorted(users, key=lambda u: ¦u.age)\n")).toBe(
      "def f(users):\n    x()\n    def function(u):\n        return u.age\n    return sorted(users, key=function)\n",
    );
  });

  it("goes above the decorators and headers it is in", () => {
    const def = "def function(x):\n    return x\n";
    expect(convert("@d(¦lambda x: x)\ndef f(): pass\n")).toBe(`${def}@d(function)\ndef f(): pass\n`);
    expect(convert("@d\ndef f(k=¦lambda x: x): pass\n")).toBe(`${def}@d\ndef f(k=function): pass\n`);
    expect(convert("if a:\n    b()\nelif any(map(¦lambda x: x, c)):\n    d()\n")).toBe(
      `${def}if a:\n    b()\nelif any(map(function, c)):\n    d()\n`,
    );
  });

  it("selects the new name in both places", () => {
    const { state } = run("a(lambda: ¦1)\n");
    expect(state.selection.ranges.map(({ from, to }) => state.sliceDoc(from, to))).toEqual(["function", "function"]);
    expect(state.selection.ranges.map(({ from }) => from)).toEqual([4, 31]);
    expect(state.selection.mainIndex).toBe(1);
  });

  it("selects the new name in a file with CRLF line endings", () => {
    const { state } = run("a(lambda: ¦1)\r\n", EditorState.lineSeparator.of("\r\n"));
    expect(state.sliceDoc()).toBe("def function():\r\n    return 1\r\na(function)\r\n");
    expect(state.selection.ranges.map(({ from }) => from)).toEqual([4, 31]);
  });

  it("picks a name the file doesn't use", () => {
    expect(convert("function = function1 = 0\na(¦lambda: 1)\n")).toBe(
      "function = function1 = 0\ndef function2():\n    return 1\na(function2)\n",
    );
  });

  it("picks a name not used anywhere else in the file", () => {
    expect(convert("def g():\n    return function, function1\na(¦lambda: 1)\n")).toBe(
      "def g():\n    return function, function1\ndef function2():\n    return 1\na(function2)\n",
    );
    expect(convert("x = function\na(¦lambda: 1)\n")).toBe(
      "x = function\ndef function1():\n    return 1\na(function1)\n",
    );
    expect(convert("a(¦lambda: 1)\nfunction = 2\n")).toBe(
      "def function1():\n    return 1\na(function1)\nfunction = 2\n",
    );
  });

  it("picks a name that only occurs inside longer identifiers", () => {
    expect(convert("functionality = function1x = 1\na(¦lambda: 1)\n")).toBe(
      "functionality = function1x = 1\ndef function():\n    return 1\na(function)\n",
    );
  });

  it("converts the innermost lambda at the caret", () => {
    expect(convert("f = lambda x: map(lambda y: ¦y, x)\n")).toBe(
      "def function(y):\n    return y\nf = lambda x: map(function, x)\n",
    );
  });

  it("converts the inner of two lambdas from the end of its body", () => {
    expect(convert("f = lambda x: map(lambda y: y¦, x)\n")).toBe(
      "def function(y):\n    return y\nf = lambda x: map(function, x)\n",
    );
  });

  it("puts a body that spans lines in parentheses unless it has its own", () => {
    expect(convert("a(¦lambda x: x +\n  1)\n")).toBe("def function(x):\n    return (x +\n  1)\na(function)\n");
    expect(convert("a(¦lambda x: [\n  x])\n")).toBe("def function(x):\n    return [\n  x]\na(function)\n");
  });
});

describe("names and values the function would lose", () => {
  it("needs the names of the comprehensions and lambdas around it", () => {
    expect(offered("[a(¦lambda: i) for i in b]\n")).toBe(false);
    expect(offered("a(¦lambda: j for i, j in b)\n")).toBe(false);
    expect(offered("[a(¦lambda k=i: k) for i in b]\n")).toBe(false);
    expect(offered("f = lambda x: map(¦lambda y: x + y, z)\n")).toBe(false);
    expect(convert("[sorted(g, key=¦lambda p: p.x) for g in b]\n")).toBe(
      "def function(p):\n    return p.x\n[sorted(g, key=function) for g in b]\n",
    );
  });

  it("can't be used by a comprehension in a class body", () => {
    expect(offered("class A:\n    x = [a(¦lambda: 1) for i in b]\n")).toBe(false);
    expect(offered("class A:\n    x = a(¦lambda: 1)\n")).toBe(true);
    expect(offered("class A:\n    def f(self):\n        return [a(¦lambda: 1) for i in b]\n")).toBe(true);
  });

  it("needs the type parameters of the statement around it", () => {
    expect(offered("class C[T](a(¦lambda: T)):\n    pass\n")).toBe(false);
    expect(offered("@d\ndef f[T](x: a(¦lambda: T)):\n    pass\n")).toBe(false);
    expect(offered("class C[T](a(¦lambda: 1)):\n    pass\n")).toBe(true);
  });

  it("needs default values that are the same above the statement", () => {
    expect(offered("while a(¦lambda v=q: v):\n    x()\n")).toBe(false);
    expect(offered("with a as b, c(¦lambda v=b: v):\n    x()\n")).toBe(false);
    expect(offered("i = 1; a(¦lambda v=i: v)\n")).toBe(false);
    expect(offered("a(n := 1, ¦lambda v=n: v)\n")).toBe(false);
    expect(offered("a(¦lambda v=n: v) if (n := g()) else 0\n")).toBe(false);
    expect(offered("a(¦lambda v=x.y: v) if x else 0\n")).toBe(false);
    expect(offered("a(q.pop(), ¦lambda v=q[0]: v)\n")).toBe(false);
    expect(offered("[¦lambda v=[]: v for i in b]\n")).toBe(false);
    expect(offered("[¦lambda v=n: v for i in b]\n")).toBe(false);
    expect(offered("for i in b:\n    a(¦lambda v=i: v)\n")).toBe(true);
    expect(offered("while a(¦lambda v=1, w=None, x=True, y='s': v):\n    x()\n")).toBe(true);
    expect(offered("while a(¦lambda v: v):\n    x()\n")).toBe(true);
  });

  it("needs a := of an outer lambda", () => {
    expect(offered("h = lambda x: a(¦lambda u: u * k) if (k := g(x)) else 0\n")).toBe(false);
    expect(offered("if n := a(¦lambda x: x):\n    b()\n")).toBe(true);
  });
});

describe("availability", () => {
  it("needs a statement that starts its line", () => {
    expect(offered("if a: f = ¦lambda: 1\n")).toBe(false);
    expect(offered("def f(): return ¦lambda: 1\n")).toBe(false);
    expect(offered("if a: \\\n  f = ¦lambda: 1\n")).toBe(false);
  });

  it("needs a place for the comments", () => {
    expect(offered("a(¦lambda x:  # why\n  x)\n")).toBe(false);
    expect(offered("a(¦lambda x: [  # why\n  x])\n")).toBe(true);
  });

  it("needs an editable Python file, an empty selection and code without errors", () => {
    expect(offered("f = ¦lambda: 1\n")).toBe(true);
    expect(offered("¦f = lambda: 1\n")).toBe(false);
    expect(offered("f = ¦lambda: 1\n", { ...ctx, readOnly: true })).toBe(false);
    expect(offered("f = ¦lambda: 1\n", { ...ctx, uiMode: "Ruby" })).toBe(false);
    expect(offered("f = ¦lambda:\n")).toBe(false);
    const view = mount("f = ¦lambda: 1\n");
    view.dispatch({ selection: { anchor: 5, head: 8 } });
    expect(pythonLambdaIntentions(view)).toEqual([]);
  });

  it("is registered with the Python context actions", () => {
    const intentions = languageSemantics("python")!.intentions!(mount("f = ¦lambda: 1\n"));
    expect(intentions.map((intention) => intention.label)).toContain(LABEL);
  });
});

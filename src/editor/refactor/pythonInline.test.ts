import { afterEach, describe, expect, it, vi } from "vitest";
import type { Extension } from "@codemirror/state";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "@/editor/lsp/lsp";
import { useProject } from "@/platform/project";
import { canInlinePythonVariable, inlinePythonVariable, pythonInlineFallback, pythonInlinePlan } from "./pythonInline";

const { showHint } = vi.hoisted(() => ({ showHint: vi.fn() }));
vi.mock("@/editor/lsp/hint", () => ({ showHint }));

const { streamSearch } = vi.hoisted(() => ({ streamSearch: vi.fn() }));
vi.mock("@/platform/textSearch", () => ({ streamSearch }));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  showHint.mockReset();
  streamSearch.mockReset();
  useProject.setState({ project: null });
});

function makeState(
  doc: string,
  selection: { anchor: number; head?: number },
  context: EditorDocContext = ctx,
  extensions: Extension[] = [],
) {
  return completedSyntaxState(
    EditorState.create({
      doc,
      selection: { anchor: selection.anchor, head: selection.head ?? selection.anchor },
      extensions: [python, lspDoc.of(context), ...extensions],
    }),
  );
}

/** `marked` with the caret at `|`. */
function caretState(marked: string, context: EditorDocContext = ctx, extensions: Extension[] = []) {
  const anchor = marked.indexOf("|");
  if (anchor < 0) throw new Error("caret marker missing");
  return makeState(marked.slice(0, anchor) + marked.slice(anchor + 1), { anchor }, context, extensions);
}

function mount(marked: string, context: EditorDocContext = ctx) {
  const view = new EditorView({ state: caretState(marked, context, [history()]) });
  views.push(view);
  return view;
}

function planned(state: EditorState) {
  const plan = pythonInlinePlan(state);
  if (!plan) throw new Error("expected an Inline Variable plan");
  return plan;
}

function applyEdits(doc: string, edits: { from: number; to: number; insert: string }[]) {
  let out = doc;
  for (const edit of [...edits].sort((a, b) => b.from - a.from || b.to - a.to)) {
    out = out.slice(0, edit.from) + edit.insert + out.slice(edit.to);
  }
  return out;
}

function inlined(marked: string) {
  const state = caretState(marked);
  const plan = planned(state);
  return { plan, text: applyEdits(state.doc.toString(), plan.edits) };
}

function inlinedSelection(doc: string, selected: string) {
  const from = doc.indexOf(selected);
  if (from < 0) throw new Error("selection missing");
  const state = makeState(doc, { anchor: from, head: from + selected.length });
  const plan = planned(state);
  return { plan, text: applyEdits(state.doc.toString(), plan.edits) };
}

describe("Python Inline Variable planner", () => {
  it.each([
    ["keeps the generator's own names", "|x = 1\nprint(x, sum(x for x in y))\n", "print(1, sum(x for x in y))\n"],
    [
      "tells the element and a later clause from the first iterable",
      "|x = [1]\nprint(sum(x for x in x if x), x)\n",
      "print(sum(x for x in [1] if x), [1])\n",
    ],
    ["keeps tuple targets", "|k = 1\nprint(k, dict((k, v) for k, v in y))\n", "print(1, dict((k, v) for k, v in y))\n"],
    [
      "replaces a use in the element and condition",
      "|x = 1\nany(a > x for a in y if x)\n",
      "any(a > 1 for a in y if 1)\n",
    ],
    ["replaces a use in the first iterable", "|x = b\nsum(a for a in x)\n", "sum(a for a in b)\n"],
    ["wraps a conditional iterable", "|x = p if q else r\nsum(a for a in x)\n", "sum(a for a in (p if q else r))\n"],
    [
      "wraps a conditional condition",
      "|x = p if q else r\nsum(a for a in b if x)\n",
      "sum(a for a in b if (p if q else r))\n",
    ],
    ["reads the first iterable outside", "|x = a + b\nprint(sum(a for a in x))\n", "print(sum(a for a in a + b))\n"],
    [
      "tells the initializer's own names from the generator's",
      "|x = sum(a for a in b)\nany(a > x for a in y)\n",
      "any(a > sum(a for a in b) for a in y)\n",
    ],
  ])("generator argument: %s", (_name, marked, text) => {
    expect(inlined(marked).text).toBe(text);
  });

  it.each([
    ["element", "|x = a + 1\nany(x > a for a in y)\n"],
    ["second iterable", "|x = a.items\nlist(b for a in y for b in x)\n"],
    ["lambda body", "|x = lambda: a\nany(x() for a in y)\n"],
    ["yield", "def f():\n    |x = yield\n    any(x > a for a in y)\n"],
    ["await", "async def f():\n    |x = await g()\n    any(x > a for a in y)\n"],
  ])("refuses when a generator argument would take over a name of the initializer: %s", (_name, marked) => {
    expect(pythonInlinePlan(caretState(marked))).toBeNull();
  });

  it("replaces a use in the first iterable of a list comprehension, which is evaluated outside of it", () => {
    expect(inlined("|x = a + b\ny = [a for a in x]\n").text).toBe("y = [a for a in a + b]\n");
    expect(pythonInlinePlan(caretState("|x = b\ny = [a for c in d for a in x]\n"))).toBeNull();
  });

  it.each(["sum(a for a in x)", "[a for a in x]", "[a for a in f(x)]", "f(a > x for a in y)"])(
    "refuses to put a := into a comprehension: %s",
    (use) => {
      expect(pythonInlinePlan(caretState(`|x = (n := g())\n${use}\n`))).toBeNull();
      expect(pythonInlinePlan(caretState(`|x = g(n := 1)\n${use}\n`))).toBeNull();
    },
  );

  it("wraps an unpacked value in a yield", () => {
    expect(inlined("def f():\n    |x = a or b\n    yield *x, c\n").text).toBe("def f():\n    yield *(a or b), c\n");
    expect(inlined("def f():\n    |x = a or b\n    y = yield *x, c\n").text).toBe(
      "def f():\n    y = yield *(a or b), c\n",
    );
  });

  it("inlines a local variable and replaces every later reference", () => {
    const result = inlined("def f():\n    |x = price + 2\n    total = x * 3\n    print(x)\n");
    expect(result.plan).toMatchObject({ name: "x", scope: "function", uses: 2 });
    expect(result.text).toBe("def f():\n    total = (price + 2) * 3\n    print(price + 2)\n");
  });

  it("plans module-level variables and works from a reference", () => {
    const moduleState = caretState("x = price + 2\ntotal = |x * 3\n");
    const modulePlan = planned(moduleState);
    expect(modulePlan).toMatchObject({ name: "x", scope: "module", uses: 1 });
    expect(applyEdits(moduleState.doc.toString(), modulePlan.edits)).toBe("total = (price + 2) * 3\n");

    const local = caretState("def f():\n    x = 1\n    return |x\n");
    expect(planned(local)).toMatchObject({ name: "x", scope: "function", uses: 1 });
    expect(applyEdits(local.doc.toString(), planned(local).edits)).toBe("def f():\n    return 1\n");
  });

  it("inlines a selected variable name", () => {
    const result = inlinedSelection("total = 1\nprint(total)\n", "total");
    expect(result.plan).toMatchObject({ name: "total", scope: "module", uses: 1 });
    expect(result.text).toBe("print(1)\n");
  });

  it("inlines an annotated simple assignment", () => {
    expect(inlined("|x: int = 1\ny = x\n").text).toBe("y = 1\n");
  });

  it("moves a trailing end-of-line comment above the removed definition", () => {
    expect(inlined("def f():\n    |x = 1  # keep\n    return x\n").text).toBe("def f():\n    # keep\n    return 1\n");
    expect(inlined("|x = 1 # note\ny = x\n").text).toBe("# note\ny = 1\n");
  });

  const precedence: [string, string, string][] = [
    ["higher precedence on the left", "|x = a * b\ny = x + c\n", "y = a * b + c\n"],
    ["lower precedence on the left", "|x = a + b\ny = x * c\n", "y = (a + b) * c\n"],
    ["keeps right-operand grouping", "|x = a + b\ny = c - x\n", "y = c - (a + b)\n"],
    ["power binds tighter than unary on its left", "|x = -a ** 2\ny = x ** 3\n", "y = (-a ** 2) ** 3\n"],
    ["power allows unary on its right", "|x = -a\ny = 2 ** x\n", "y = 2 ** -a\n"],
    ["power is right-associative on its right", "|x = a ** b\ny = c ** x\n", "y = c ** a ** b\n"],
    ["not wraps lower-precedence operands", "|x = a or b\ny = not x\n", "y = not (a or b)\n"],
    ["not before a comparison needs no parentheses", "|x = a == b\ny = not x\n", "y = not a == b\n"],
    ["unary before power needs no parentheses", "|x = a ** b\ny = -x\n", "y = -a ** b\n"],
    ["comparisons do not chain", "|x = a < b\ny = x < c\n", "y = (a < b) < c\n"],
    ["conditional binds lower than arithmetic", "|x = a if b else c\ny = x + 1\n", "y = (a if b else c) + 1\n"],
    [
      "conditional inside a conditional",
      "|x = a if b else c\ny = x if d else e\n",
      "y = (a if b else c) if d else e\n",
    ],
    ["and wraps or", "|x = a or b\ny = x and c\n", "y = (a or b) and c\n"],
    ["or keeps and", "|x = a and b\ny = x or c\n", "y = a and b or c\n"],
    ["lambda callee is parenthesized", "|x = lambda: 1\ny = x()\n", "y = (lambda: 1)()\n"],
    ["lambda argument needs no parentheses", "|x = lambda: 1\nf(x)\n", "f(lambda: 1)\n"],
    [
      "await receiver is parenthesized",
      "async def f():\n    |x = await get()\n    return x.attr\n",
      "async def f():\n    return (await get()).attr\n",
    ],
    [
      "await operand is parenthesized",
      "async def f():\n    |x = await get()\n    return await x\n",
      "async def f():\n    return await (await get())\n",
    ],
    ["subscript receiver is parenthesized", "|x = a + b\ny = x[0]\n", "y = (a + b)[0]\n"],
    ["subscript index parentheses lower precedence", "|x = a if b else c\nd[x]\n", "d[(a if b else c)]\n"],
    ["integer attribute receiver is parenthesized", "|x = 1\ny = x.real\n", "y = (1).real\n"],
    ["list star operand needs bitwise precedence", "|x = a or b\ny = [*x]\n", "y = [*(a or b)]\n"],
    ["call star argument allows an or expression", "|x = a or b\nf(*x)\n", "f(*a or b)\n"],
    ["dict key parentheses lower precedence", "|x = a if b else c\nd = {x: 1}\n", "d = {(a if b else c): 1}\n"],
    ["walrus value parentheses lower precedence", "|x = a if b else c\nf(y := x)\n", "f(y := (a if b else c))\n"],
    ["bare tuple initializer is wrapped", "|x = a, b\nf(x)\n", "f((a, b))\n"],
    ["bare tuple initializer as subscript receiver", "|x = a, b\ny = x[0]\n", "y = (a, b)[0]\n"],
    ["conditional tuple element needs no parentheses", "|x = a if b else c\ny = x, 2\n", "y = a if b else c, 2\n"],
    ["walrus initializer parentheses are kept", "|x = (y := 1)\nz = x\n", "z = (y := 1)\n"],
  ];
  it.each(precedence)("parenthesizes by precedence: %s", (_name, marked, expected) => {
    expect(inlined(marked).text).toBe(expected);
  });

  it.each([
    ["in the statement that uses it", "|x = a * 2\na = x + 1\n", "a = a * 2 + 1\n"],
    ["in an augmented assignment that uses it", "|x = a * 2\na += x\n", "a += a * 2\n"],
    ["in the attribute it was read from", "|x = p.n + 1\np.n = x\n", "p.n = p.n + 1\n"],
    ["after the last use", "|x = a\nprint(x)\na = 1\n", "print(a)\na = 1\n"],
    ["after the loop that uses it", "|x = a\nfor i in x:\n    i()\na = 1\n", "for i in a:\n    i()\na = 1\n"],
    ["by the loop over it", "|x = i\nfor i in x:\n    print(i)\n", "for i in i:\n    print(i)\n"],
    ["in another branch", "|x = a\nif b:\n    a = 1\nelse:\n    print(x)\n", "if b:\n    a = 1\nelse:\n    print(a)\n"],
    ["in a nested scope", "|x = a\ndef g():\n    a = 1\nprint(x)\n", "def g():\n    a = 1\nprint(a)\n"],
    ["to an attribute of another object", "|x = p.a\nq.a = 1\nprint(x)\n", "q.a = 1\nprint(p.a)\n"],
    ["to another attribute", "|x = p.a\np.b = 1\nprint(x)\n", "p.b = 1\nprint(p.a)\n"],
    ["to another element", "|x = p[0]\np[1] = 1\nprint(x)\n", "p[1] = 1\nprint(p[0])\n"],
    ["to an element of the same object", "|x = a\na[0] = 1\nprint(x)\n", "a[0] = 1\nprint(a)\n"],
    ["where a lambda reads it late", "|x = lambda: a\na = 1\nx()\n", "a = 1\n(lambda: a)()\n"],
    ["to a comprehension's own name", "|x = [i for i in a]\ni = 1\nprint(x)\n", "i = 1\nprint([i for i in a])\n"],
    ["to a generator's own name", "|x = sum(i for i in a)\ni = 1\nprint(x)\n", "i = 1\nprint(sum(i for i in a))\n"],
    ["by the function it is a default of", "|x = a\ndef a(f=x):\n    f()\n", "def a(f=a):\n    f()\n"],
    ["by the argument that uses it", "|x = a * 2\nf(a := x)\n", "f(a := a * 2)\n"],
    ["to an attribute after a method call", "|x = p.load()\np.done = 1\nprint(x)\n", "p.done = 1\nprint(p.load())\n"],
    [
      "in another case",
      "|x = a\nmatch b:\n    case 1:\n        a = 1\n    case 2:\n        print(x)\n",
      "match b:\n    case 1:\n        a = 1\n    case 2:\n        print(a)\n",
    ],
    ["to an attribute of an object in a list", "|x = [p, (q)]\nq.n = 1\nprint(x)\n", "q.n = 1\nprint([p, (q)])\n"],
    ["to an attribute after an identity check", "|x = p is None\np.n = 1\nprint(x)\n", "p.n = 1\nprint(p is None)\n"],
    ["to a keyword argument's name", "|x = f(k=1)\nk = 2\nprint(x)\n", "k = 2\nprint(f(k=1))\n"],
  ])("inlines when a name in the initializer is assigned %s", (_name, marked, expected) => {
    expect(inlined(marked).text).toBe(expected);
  });

  it("inlines into simple f-string expressions when the initializer is safe", () => {
    expect(inlined('|x = 1\ns = f"{x}"\n').text).toBe('s = f"{1}"\n');
    expect(inlined('|x = a + b\ns = f"{x}"\n').text).toBe('s = f"{a + b}"\n');
    expect(inlined('|x = a if b else c\ns = f"{x}"\n').text).toBe('s = f"{(a if b else c)}"\n');
    expect(inlined('|x = 1\ns = f"{x!r}"\n').text).toBe('s = f"{1!r}"\n');
  });

  it("applies the inline as one undoable transaction and places the caret at the first inlined use", async () => {
    const view = mount("|x = 1\ny = x + 2\n");
    expect(canInlinePythonVariable(view)).toBe(true);
    const plan = planned(view.state);
    expect(plan).toMatchObject({ name: "x", scope: "module", uses: 1, caret: 4 });
    await expect(inlinePythonVariable(view)).resolves.toBe(true);
    expect(showHint).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("y = 1 + 2\n");
    expect(view.state.selection.main.head).toBe(4);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("x = 1\ny = x + 2\n");
  });
});

describe("Python Inline Variable refusals", () => {
  const refusals: [string, string, string][] = [
    ["never used", "|x = 1\n", "Variable is never used"],
    ["reassigned", "|x = 1\nx = 2\ny = x\n", "Variable is reassigned"],
    ["multiple definitions", "x = 1\n|x = 2\ny = x\n", "Variable has more than one definition"],
    ["branch definition", "if ok:\n    |x = 1\ny = x\n", "Variable is defined in a branch"],
    ["tuple assignment", "a, |b = 1, 2\nprint(b)\n", "Only a simple single-line assignment can be inlined"],
    ["chained assignment", "|a = b = 1\nprint(a)\n", "Only a simple single-line assignment can be inlined"],
    ["augmented assignment", "|x += 1\n", "Only a simple single-line assignment can be inlined"],
    ["annotation without value", "|x: int\n", "Only a simple single-line assignment can be inlined"],
    ["walrus target", "f(|y := 1)\n", "Only a simple single-line assignment can be inlined"],
    ["multiline definition", "|x = (1 +\n    2)\ny = x\n", "The definition spans several lines"],
    ["shared-line definition", "a = 1; |x = 2\ny = x\n", "The definition shares its line with another statement"],
    ["self reference", "|x = x + 1\ny = x\n", "Variable is used in its own initializer"],
    ["use before definition", "y = x\n|x = 1\n", "Variable is used before its definition"],
    [
      "nested function capture",
      "def outer():\n    |x = 1\n    def inner():\n        return x\n    return inner\n",
      "Variable is used in a nested function, lambda, or comprehension",
    ],
    [
      "lambda capture",
      "def f():\n    |x = 1\n    return lambda: x\n",
      "Variable is used in a nested function, lambda, or comprehension",
    ],
    [
      "comprehension capture",
      "def f():\n    |x = 1\n    return [x for i in range(3)]\n",
      "Variable is used in a nested function, lambda, or comprehension",
    ],
    ["class body use", "|x = 1\nclass C:\n    y = x\n", "Variable is used in a class body"],
    [
      "f-string format spec",
      '|x = 1\ns = f"{x:>10}"\n',
      "The variable is used in an f-string that cannot be inlined safely",
    ],
    [
      "f-string self documenting",
      '|x = 1\ns = f"{x=}"\n',
      "The variable is used in an f-string that cannot be inlined safely",
    ],
    [
      "f-string nested spec",
      '|x = 1\ns = f"{x:{x}}"\n',
      "The variable is used in an f-string that cannot be inlined safely",
    ],
    [
      "f-string quoted initializer",
      '|name = "hi"\ns = f"{name}"\n',
      "The variable is used in an f-string that cannot be inlined safely",
    ],
    ["decorator use", "|x = f\n@x\ndef g():\n    pass\n", "Variable is used in an unsupported context"],
    ["type alias use", "|x = int\ntype A = x\n", "Variable is used in an unsupported context"],
    ...(
      [
        ["swap", "|tmp = a\na = b\nb = tmp\n"],
        ["parameter", "def f(n):\n    |old = n\n    n += 1\n    return old\n"],
        ["global", "def f():\n    global n\n    |old = n\n    n += 1\n    return old\n"],
        ["attribute", "def f(self):\n    |old = self.count\n    self.count += 1\n    return old\n"],
        ["attribute of the receiver", "def f(self):\n    |x = self.a.b\n    self.a = None\n    return x\n"],
        ["element swap", "def f(a, i, j):\n    |t = a[i]\n    a[i] = a[j]\n    a[j] = t\n"],
        ["element with another index", "|x = a[0]\na[i] = 1\nprint(x)\n"],
        ["element of a copied list", "|x = list(a)\na[0] = 1\nprint(x)\n"],
        ["element read by a method", "|x = p.d.copy()\np.d[k] = 1\nprint(x)\n"],
        ["element with its key in other quotes", "|x = d['k']\nd[\"k\"] = 1\nprint(x)\n"],
        ["index of a later target", "|j = a[i]\na[i], a[j] = a[j], a[i]\n"],
        ["index of a for target", "|x = i\nfor a[x] in y:\n    i += 1\n"],
        ["element after a deleted one", "|x = a[1]\ndel a[0]\nprint(x)\n"],
        ["copied object", "|x = copy(p)\np.n += 1\nprint(x)\n"],
        ["dump of a nested element", "|x = dumps(c)\nc['a']['b'] = 1\nprint(x)\n"],
        ["unpacked list", "|x = *a, 0\na[0] = 1\nprint(x)\n"],
        ["default value of a lambda", "|x = lambda v=p.n: v\np.n = 2\nx()\n"],
        ["class body", "|x = d[k]\nclass C:\n    d[k] = 2\nprint(x)\n"],
        ["with target in parentheses", "|x = a\nwith g() as (a, b):\n    print(x)\n"],
        ["with target in parentheses on one line", "|x = a\nwith g() as (a, b): print(x)\n"],
        ["attribute as a with target in parentheses", "|x = p.a\nwith g() as (p.a, b):\n    print(x)\n"],
        ["unfinished annotation", "|x = a\na: list[x\nprint(x)\n"],
        ["copy method", "|x = p.copy()\np.n += 1\nprint(x)\n"],
        ["receiver with another index", "|x = m[0][0]\nm[i][0] = 5\nprint(x)\n"],
        ["receiver with its key in other quotes", "|x = d['k'].n\nd[\"k\"].n = 1\nprint(x)\n"],
        ["deleted element", "|x = d[k]\ndel d[k]\nprint(x)\n"],
        ["part of a tuple target", "|x = p.a\n(q, [p.a]) = r\nprint(x)\n"],
        ["for target", "|x = i + 1\nfor i in x, 2:\n    print(x)\n"],
        ["attribute as a for target", "|x = p.a\nfor p.a in y:\n    print(x)\n"],
        ["with target", "|x = f\nwith g() as f:\n    print(x)\n"],
        ["attribute as a with target", "|x = p.a\nwith g() as p.a:\n    print(x)\n"],
        ["except target", "|x = e\ntry:\n    f()\nexcept OSError as e:\n    print(x)\n"],
        ["walrus", "|x = a\nif (a := f()):\n    print(x)\n"],
        ["next pass of a while loop", "|x = a\nwhile x < 9:\n    a += 1\n"],
        ["next pass of a for loop", "|x = a\nfor i in y:\n    print(x)\n    a = i\n"],
        ["other branch in a loop", "|x = a\nfor i in y:\n    if i:\n        a = i\n    else:\n        print(x)\n"],
        ["import", "|x = path\nfrom os import path\nprint(x)\n"],
        ["iterable of a comprehension", "|x = [i for i in a]\na = 1\nprint(x)\n"],
      ] as const
    ).map(([name, marked]): [string, string, string] => [
      `an updated initializer (${name})`,
      marked,
      "Variables used in the initializer are updated",
    ]),
  ];
  it.each(refusals)("refuses %s with an IDEA-style hint", async (_name, marked, reason) => {
    const view = mount(marked);
    expect(canInlinePythonVariable(view)).toBe(false);
    await expect(inlinePythonVariable(view)).resolves.toBe(true);
    expect(showHint).toHaveBeenCalledWith(view, `Cannot perform refactoring. ${reason}`);
  });

  it("keeps the document unchanged when refusing", async () => {
    const view = mount("|x = 1\n");
    await expect(pythonInlineFallback(view)).resolves.toBe(true);
    expect(showHint).toHaveBeenCalledWith(view, "Cannot perform refactoring. Variable is never used");
    expect(view.state.doc.toString()).toBe("x = 1\n");
  });
});

describe("Python Inline Variable ownership and document checks", () => {
  const unowned: [string, string][] = [
    ["function definition", "def |helper():\n    pass\nprint(helper())\n"],
    ["function call", "def helper():\n    pass\nprint(|helper())\n"],
    ["parameter", "def f(|x):\n    return x\n"],
    ["import", "import os\nprint(|os)\n"],
    ["class attribute", "class C:\n    |x = 1\n    y = x\n"],
    ["class reference", "class C:\n    x = 1\ny = |C().x\n"],
    ["keyword argument name", "x = 1\ndef f(a=0):\n    pass\nf(|x=1)\n"],
    ["unresolved name", "total = |price * 2\n"],
  ];
  it.each(unowned)("returns false for %s so the server or install prompt handles it", async (_name, marked) => {
    const view = mount(marked);
    expect(canInlinePythonVariable(view)).toBe(false);
    await expect(inlinePythonVariable(view)).resolves.toBe(false);
    await expect(pythonInlineFallback(view)).resolves.toBe(false);
    expect(showHint).not.toHaveBeenCalled();
  });

  it("handles read-only files and non-Python documents", async () => {
    const readOnly = mount("|x = 1\ny = x\n", { ...ctx, readOnly: true });
    expect(canInlinePythonVariable(readOnly)).toBe(false);
    await expect(inlinePythonVariable(readOnly)).resolves.toBe(true);
    expect(showHint).toHaveBeenCalledWith(readOnly, "Cannot perform refactoring. The file is read-only");

    showHint.mockReset();
    const rust = mount("|x = 1\ny = x\n", { ...ctx, path: "/p/m.rs", language: "rust", uiMode: "Rust" });
    expect(canInlinePythonVariable(rust)).toBe(false);
    await expect(inlinePythonVariable(rust)).resolves.toBe(true);
    expect(showHint).toHaveBeenCalledWith(
      rust,
      "Cannot perform refactoring. Inline Variable is not supported for Rust",
    );

    showHint.mockReset();
    await expect(pythonInlineFallback(rust)).resolves.toBe(false);
    expect(showHint).not.toHaveBeenCalled();
  });

  it("refuses a module-level variable that other files mention", async () => {
    useProject.setState({ project: { root: "/p" } as never });
    const found = (paths: string[]) =>
      streamSearch.mockImplementation(async (_id, _query, onFile: (file: { path: string }) => void) => {
        for (const path of paths) onFile({ path });
        return {};
      });

    found(["/p/m.py", "/p/other.py"]);
    const other = mount("|value = 1\nprint(value)\n");
    await expect(inlinePythonVariable(other)).resolves.toBe(true);
    expect(streamSearch.mock.calls[0]![1]).toMatchObject({ pattern: "value", wholeWord: true });
    expect(showHint).toHaveBeenCalledWith(other, "Cannot perform refactoring. Variable is used in other files");
    expect(other.state.doc.toString()).toBe("value = 1\nprint(value)\n");

    showHint.mockReset();
    found(["/p/m.py"]);
    const alone = mount("|value = 1\nprint(value)\n");
    await expect(inlinePythonVariable(alone)).resolves.toBe(true);
    expect(showHint).not.toHaveBeenCalled();
    expect(alone.state.doc.toString()).toBe("print(1)\n");

    showHint.mockReset();
    streamSearch.mockResolvedValue(null);
    const unknown = mount("|value = 1\nprint(value)\n");
    await expect(inlinePythonVariable(unknown)).resolves.toBe(true);
    expect(showHint).toHaveBeenCalledWith(
      unknown,
      "Cannot perform refactoring. Other files could not be searched for 'value'",
    );
    expect(unknown.state.doc.toString()).toBe("value = 1\nprint(value)\n");
  });

  /** A file the parser does not finish in one go, with a use of `x` at its end. */
  function longFile() {
    const body = "def f(a, b):\n    return a[b] + 'abc' * 3\n".repeat(20_000);
    const extensions = [python, lspDoc.of(ctx)];
    const view = new EditorView({ state: EditorState.create({ doc: `x = 1\n${body}print(x)\n`, extensions }) });
    views.push(view);
    return { view, body };
  }

  it("replaces uses at the end of a long file that is not parsed yet", async () => {
    const { view, body } = longFile();
    expect(await inlinePythonVariable(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(`${body}print(1)\n`);
  });

  it("leaves a file without a parser to the caller", async () => {
    const state = EditorState.create({ doc: "x = 1\nprint(x)\n", extensions: [lspDoc.of(ctx)] });
    const view = new EditorView({ state });
    views.push(view);
    expect(await inlinePythonVariable(view)).toBe(false);
  });

  it("changes nothing when the text changes while a long file is parsed", async () => {
    const { view } = longFile();
    const done = inlinePythonVariable(view);
    view.dispatch({ changes: { from: 0, insert: "\n" } });
    const text = view.state.doc.toString();
    expect(await done).toBe(true);
    expect(view.state.doc.toString()).toBe(text);
    expect(showHint).toHaveBeenCalledWith(view, expect.stringContaining("The file changed meanwhile"));
  });

  it("does not search other files for a local variable", async () => {
    useProject.setState({ project: { root: "/p" } as never });
    const view = mount("def f():\n    |x = 1\n    return x\n");
    await expect(inlinePythonVariable(view)).resolves.toBe(true);
    expect(streamSearch).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("def f():\n    return 1\n");
  });
});

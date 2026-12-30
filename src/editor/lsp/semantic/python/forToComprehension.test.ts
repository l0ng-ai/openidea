import { afterEach, describe, expect, it } from "vitest";
import { indentUnit } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import { pythonForToComprehensionIntentions } from "./forToComprehension";
import "./index";

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
const views: EditorView[] = [];
const LIST = "Convert to list comprehension";
const SET = "Convert to set comprehension";
const DICT = "Convert to dict comprehension";

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** `marked` with the caret at `¦`. */
function mount(marked: string, context: EditorDocContext = ctx, unit = "    ", extra: Extension = []) {
  const anchor = marked.indexOf("¦");
  const state = completedSyntaxState(
    EditorState.create({
      doc: marked.replace("¦", ""),
      selection: { anchor },
      extensions: [python, lspDoc.of(context), indentUnit.of(unit), extra],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

const offered = (marked: string, context = ctx) =>
  pythonForToComprehensionIntentions(mount(marked, context)).length > 0;

/** The document after the conversion at `¦`, or null when none is offered. */
function convert(marked: string, label: string, unit = "    ", extra: Extension = []): string | null {
  const view = mount(marked, ctx, unit, extra);
  const [intention] = pythonForToComprehensionIntentions(view);
  if (!intention) return null;
  expect(intention.label).toBe(label);
  intention.run();
  return view.state.sliceDoc();
}

describe("Convert for loop to comprehension", () => {
  it("rewrites a list-building loop from any caret position in the loop", () => {
    const expected = "result = [x * 2 for x in items]\n";
    for (const marked of [
      "result = []\n¦for x in items:\n    result.append(x * 2)\n",
      "result = []\nfor ¦x in items:\n    result.append(x * 2)\n",
      "result = []\nfor x in ¦items:\n    result.append(x * 2)\n",
      "result = []\nfor x in items:\n    result.append(x¦ * 2)\n",
      "result = []\nfor x in items:\n    result.append(x * 2)¦\n",
    ])
      expect(convert(marked, LIST), marked).toBe(expected);
  });

  it("rewrites set and dict loops", () => {
    expect(convert("result = set()\nfor ¦x in items:\n    result.add(x)\n", SET)).toBe("result = {x for x in items}\n");
    expect(convert("result = {}\nfor ¦k, v in pairs:\n    result[k] = v\n", DICT)).toBe(
      "result = {k: v for k, v in pairs}\n",
    );
  });

  it("adds if guards as comprehension filters", () => {
    expect(convert("result = []\nfor ¦x in items:\n    if x > 0:\n        result.append(x * 2)\n", LIST)).toBe(
      "result = [x * 2 for x in items if x > 0]\n",
    );
    expect(convert("result = set()\nfor ¦x in items:\n    if x > 0:\n        result.add(x)\n", SET)).toBe(
      "result = {x for x in items if x > 0}\n",
    );
    expect(convert("result = {}\nfor ¦k, v in pairs:\n    if v > 0:\n        result[k] = v\n", DICT)).toBe(
      "result = {k: v for k, v in pairs if v > 0}\n",
    );
    expect(
      convert("result = []\nfor ¦x in items:\n    if x > 0:\n        if x < 10:\n            result.append(x)\n", LIST),
    ).toBe("result = [x for x in items if x > 0 if x < 10]\n");
  });

  it("flattens nested loops into for clauses", () => {
    expect(convert("result = []\nfor ¦x in xs:\n    for y in ys:\n        result.append((x, y))\n", LIST)).toBe(
      "result = [(x, y) for x in xs for y in ys]\n",
    );
    expect(convert("result = []\nfor x in xs:\n    for ¦y in ys:\n        result.append(y)\n", LIST)).toBe(
      "result = [y for x in xs for y in ys]\n",
    );
    expect(
      convert(
        [
          "result = []",
          "for ¦x in xs:",
          "    for y in ys:",
          "        if x != y:",
          "            result.append(x + y)",
          "",
        ].join("\n"),
        LIST,
      ),
    ).toBe("result = [x + y for x in xs for y in ys if x != y]\n");
  });

  it("keeps tuple targets and the exact operand text", () => {
    expect(convert("result = []\nfor ¦k, v in pairs:\n    result.append(k)\n", LIST)).toBe(
      "result = [k for k, v in pairs]\n",
    );
    expect(convert("result = []\nfor ¦x in  data[ 0 ]:\n    result.append(x  *  2)\n", LIST)).toBe(
      "result = [x  *  2 for x in data[ 0 ]]\n",
    );
  });

  it("keeps the indentation inside a function and the following statements", () => {
    expect(
      convert(
        "def f(items):\n    result = []\n    for ¦x in items:\n        result.append(x * 2)\n    return result\n",
        LIST,
      ),
    ).toBe(["def f(items):", "    result = [x * 2 for x in items]", "    return result", ""].join("\n"));
    expect(convert("def f():\n\tresult = []\n\tfor ¦x in items:\n\t\tresult.append(x)\n", LIST, "\t")).toBe(
      "def f():\n\tresult = [x for x in items]\n",
    );
  });

  it("keeps CRLF line breaks", () => {
    expect(
      convert(
        "result = []\r\nfor ¦x in items:\r\n    result.append(x)\r\nnext = 1\r\n",
        LIST,
        "    ",
        EditorState.lineSeparator.of("\r\n"),
      ),
    ).toBe("result = [x for x in items]\r\nnext = 1\r\n");
  });

  it("keeps surrounding statements and comments", () => {
    expect(
      convert(
        "# keep\nitems = get_items()\nresult = []\nfor ¦x in items:\n    result.append(x)\nprint(result)\n",
        LIST,
      ),
    ).toBe("# keep\nitems = get_items()\nresult = [x for x in items]\nprint(result)\n");
  });

  it("is not offered when a loop target is used after the loop", () => {
    for (const code of [
      "result = []\nfor ¦x in items:\n    result.append(x)\nprint(x)\n",
      "result = []\nfor ¦k, v in pairs:\n    result.append(k)\nprint(v)\n",
      "result = []\nfor ¦x in items:\n    result.append(x)\n# x is mentioned later\n",
      "result = []\nfor ¦x in items:\n    result.append(x)\nprint('x')\n",
    ])
      expect(offered(code), code).toBe(false);
    expect(convert("result = []\nfor ¦x in items:\n    result.append(x)\nprint(max_value)\n", LIST)).toBe(
      "result = [x for x in items]\nprint(max_value)\n",
    );
    expect(convert("x = 0\nresult = []\nfor ¦x in items:\n    result.append(x)\nprint(result)\n", LIST)).toBe(
      "x = 0\nresult = [x for x in items]\nprint(result)\n",
    );
  });

  it("is offered when a loop target only occurs after the loop inside longer identifiers", () => {
    expect(convert("result = []\nfor ¦total in items:\n    result.append(total)\nprint(total_count)\n", LIST)).toBe(
      "result = [total for total in items]\nprint(total_count)\n",
    );
    expect(convert("result = []\nfor ¦total in items:\n    result.append(total)\nprint(grand_total)\n", LIST)).toBe(
      "result = [total for total in items]\nprint(grand_total)\n",
    );
    expect(convert("result = []\nfor ¦x in items:\n    result.append(x)\n# x\u0301 later\n", LIST)).toBe(
      "result = [x for x in items]\n# x\u0301 later\n",
    );
  });

  it("is not offered when code above the loop reads a loop target later", () => {
    for (const code of [
      "x = None\nfor row in rows:\n    print(x)\n    result = []\n    for ¦x in row:\n        result.append(x)\n",
      "x = 1\nwhile x:\n    result = []\n    for ¦x in items:\n        result.append(x)\n",
      "def last():\n    return x\nresult = []\nfor ¦x in items:\n    result.append(x)\nlast()\n",
      "last = lambda: x\nresult = []\nfor ¦x in items:\n    result.append(x)\nlast()\n",
      "def f():\n    global x\n    result = []\n    for ¦x in items:\n        result.append(x)\n",
      "def f():\n    x = 0\n    def g():\n        nonlocal x\n        result = []\n        for ¦x in items:\n            result.append(x)\n    g()\n    return 1\n",
    ])
      expect(offered(code), code).toBe(false);
  });

  it("is offered when code above the loop has its own variable of that name", () => {
    for (const code of [
      "def f(x):\n    return x\nresult = []\nfor ¦x in items:\n    result.append(x)\n",
      "for row in rows:\n    for x in row:\n        print(x)\n    result = []\n    for ¦x in row:\n        result.append(x)\n",
      "for row in rows:\n    print([x for x in row])\n    result = []\n    for ¦x in row:\n        result.append(x)\n",
      "def g():\n    return x\ndef f():\n    result = []\n    for ¦x in items:\n        result.append(x)\n",
      "def f():\n    x = 0\n    def g():\n        nonlocal x\n        x += 1\n    g()\nresult = []\nfor ¦x in items:\n    result.append(x)\n",
      "x = 0\nprint(x)\nresult = []\nfor ¦x in items:\n    result.append(x)\n",
    ])
      expect(offered(code), code).toBe(true);
  });

  it("is not offered when a clause reads a name that a later clause binds", () => {
    for (const code of [
      "result = []\nfor ¦x in xs:\n    for y in y:\n        result.append(y)\n",
      "result = []\nfor ¦x in xs:\n    if y:\n        for y in x:\n            result.append(y)\n",
    ])
      expect(offered(code), code).toBe(false);
    for (const iterable of ["sorted(x, key=len)", "sorted(x, key=lambda key: -key)", "[key for key in x]"])
      expect(
        offered(`result = []\nfor ¦x in xs:\n    for key in ${iterable}:\n        result.append(key)\n`),
        iterable,
      ).toBe(true);
    for (const iterable of ["map(lambda: key, x)", "[key for key in key]", "sorted(x, key=key)"])
      expect(
        offered(`result = []\nfor ¦x in xs:\n    for key in ${iterable}:\n        result.append(key)\n`),
        iterable,
      ).toBe(false);
    expect(convert("result = []\nfor ¦x in x:\n    for x in x:\n        result.append(x)\n", LIST)).toBe(
      "result = [x for x in x for x in x]\n",
    );
  });

  it("is not offered when the loop's body calls super() or locals()", () => {
    const method = (iterable: string, item: string) =>
      `class A(B):\n    def f(self):\n        result = []\n        for ¦x in ${iterable}:\n            result.append(${item})\n`;
    for (const item of ["super().f(x)", "'%(x)s' % locals()", "vars( )", "len(dir())"])
      expect(offered(method("items", item)), item).toBe(false);
    for (const item of ["super(A, self).f(x)", "vars(x)", "self.locals()", "locals"])
      expect(offered(method("items", item)), item).toBe(true);
    expect(offered(method("super().f()", "x"))).toBe(true);
  });

  it("checks for loop targets after the end of the loop's last line", () => {
    expect(offered("result = []\nfor ¦x in items:\n    result.append(x)\nx = 1\n")).toBe(false);
    expect(convert("result = []\nfor ¦x in items:\n    result.append(x)\nx_total = 1\n", LIST)).toBe(
      "result = [x for x in items]\nx_total = 1\n",
    );
    expect(offered("result = []\nfor ¦x in items:\n    result.append(x)\n\nprint(x)\n")).toBe(false);
    expect(convert("x = 0\nresult = []\nfor ¦x in items:\n    result.append(x)\nprint(x_count)\n", LIST)).toBe(
      "x = 0\nresult = [x for x in items]\nprint(x_count)\n",
    );
  });

  it("is not offered when the loop reads the collection it fills", () => {
    for (const code of [
      "result = []\nfor ¦x in items:\n    result.append(result[x])\n",
      "result = []\nfor ¦x in result:\n    result.append(x)\n",
      "result = []\nfor ¦x in items:\n    if result:\n        result.append(x)\n",
      "result = set()\nfor ¦x in items:\n    result.add(result)\n",
      "result = {}\nfor ¦k, v in pairs:\n    result[k] = result\n",
      "result = {}\nfor ¦k, v in pairs:\n    result[result] = v\n",
      "result = []\nfor ¦result in items:\n    result.append(1)\n",
    ])
      expect(offered(code), code).toBe(false);
  });

  it("is not offered when the body is not exactly the collection update", () => {
    for (const code of [
      "result = []\nfor ¦x in items:\n    result.append(x)\n    result.append(x)\n",
      "result = []\nfor ¦x in items:\n    result.append(x)\n    x = 1\n",
      "result = []\nfor ¦x in items:\n    pass\n",
      "result = []\nfor ¦x in items:\n    if x:\n        result.append(x)\n    else:\n        result.append(0)\n",
      "result = []\nfor ¦x in items:\n    if x:\n        result.append(x)\n    elif y:\n        result.append(y)\n",
      "result = []\nfor ¦x in items:\n    result.append(x)\nelse:\n    pass\n",
      "result = []\nfor ¦x in items:\n    break\n",
      "result = []\nfor ¦x in items:\n    continue\n",
      "def f(items):\n    result = []\n    for ¦x in items:\n        return x\n",
      "result = []\nasync for ¦x in items:\n    result.append(x)\n",
      "result = []\nfor ¦x in items: result.append(x)\n",
      "result = []\nfor ¦x in items:  # why\n    result.append(x)\n",
      "result = []\nfor ¦x in items:\n    result.append(x)  # why\n",
      "result = []\nfor ¦x in items:\n    # why\n    result.append(x)\n",
      "result = []\nfor ¦x in items \\\n        :\n    result.append(x)\n",
    ])
      expect(offered(code), code).toBe(false);
  });

  it("is not offered when the collection is not a plain fresh assignment just before the loop", () => {
    for (const code of [
      "result: list[int] = []\nfor ¦x in items:\n    result.append(x)\n",
      "self.result = []\nfor ¦x in items:\n    self.result.append(x)\n",
      "result = list()\nfor ¦x in items:\n    result.append(x)\n",
      "result = [1]\nfor ¦x in items:\n    result.append(x)\n",
      "result = [ ]  # note\nfor ¦x in items:\n    result.append(x)\n",
      "result = []\nx = 1\nfor ¦x in items:\n    result.append(x)\n",
      "result = []\n\nfor ¦x in items:\n    result.append(x)\n",
      "if c:\n    result = []\nfor ¦x in items:\n    result.append(x)\n",
      "result = []\nif c:\n    for ¦x in items:\n        result.append(x)\n",
      "result = set()\nfor ¦x in items:\n    result.append(x)\n",
      "result = []\nfor ¦x in items:\n    result.add(x)\n",
      "result = {}\nfor ¦x in items:\n    result.append(x)\n",
      "result = {1: 2}\nfor ¦x in items:\n    result[x] = x\n",
      "result = set([1])\nfor ¦x in items:\n    result.add(x)\n",
    ])
      expect(offered(code), code).toBe(false);
  });

  it("is not offered for other bodies, walrus expressions or multiline operands", () => {
    for (const code of [
      "result = []\nfor ¦x in items:\n    result.append(x, y)\n",
      "result = []\nfor ¦x in items:\n    result.append(*x)\n",
      "result = []\nfor ¦x in items:\n    result.append(x,)\n",
      "result = []\nfor ¦x in items:\n    result.append()\n",
      "result = []\nfor ¦x in items:\n    other.append(x)\n",
      "result = []\nfor ¦x in items:\n    result.append(x := x)\n",
      "result = []\nfor ¦x in items:\n    if (y := f(x)):\n        result.append(y)\n",
      "result = {}\nfor ¦k, v in pairs:\n    result[k] += v\n",
      "result = {}\nfor ¦k, v in pairs:\n    result[k:1] = v\n",
      "result = {}\nfor ¦k, v in pairs:\n    result[k], other = v, k\n",
      "result = {}\nfor ¦k, v in pairs:\n    result[k] = v = 1\n",
      "result = {}\nfor ¦k, v in pairs:\n    result[k] = v, k\n",
      "result = []\nfor ¦x in (\n    items\n):\n    result.append(x)\n",
      "result = []\nfor ¦x in items:\n    if (\n        x > 0\n    ):\n        result.append(x)\n",
    ])
      expect(offered(code), code).toBe(false);
  });

  it("is not offered when the loop has a syntax error", () => {
    for (const code of [
      "result = []\nfor ¦x in items:\nresult.append(x)\n",
      "result = []\nfor ¦x in items\n    result.append(x)\n",
      "result = []\nfor ¦x in items +:\n    result.append(x)\n",
      "result = []\nfor ¦x in items:\n    result.append(x 1)\n",
      "result = []\nfor ¦x in items:\n    if x +:\n        result.append(x)\n",
    ])
      expect(offered(code), code).toBe(false);
  });

  it("is not offered in a class body, where comprehensions see a different scope", () => {
    expect(offered("class C:\n    result = []\n    for ¦x in items:\n        result.append(x)\n")).toBe(false);
    expect(
      convert(
        [
          "class C:",
          "    def f(self):",
          "        result = []",
          "        for ¦x in items:",
          "            result.append(x)",
          "",
        ].join("\n"),
        LIST,
      ),
    ).toBe(["class C:", "    def f(self):", "        result = [x for x in items]", ""].join("\n"));
  });

  it("needs the caret in the loop, an editable Python file and an empty selection", () => {
    const code = "result = []\nfor ¦x in items:\n    result.append(x)\n";
    expect(offered(code)).toBe(true);
    expect(offered(code, { ...ctx, readOnly: true })).toBe(false);
    expect(offered(code, { ...ctx, uiMode: "Ruby" })).toBe(false);
    expect(offered("result = []\nfor x in items:\n    result.append(x)\n¦next = 1\n")).toBe(false);
    const selected = mount(code);
    selected.dispatch({ selection: { anchor: 0, head: 2 } });
    expect(pythonForToComprehensionIntentions(selected)).toEqual([]);
    const readOnly = mount(code, ctx, "    ", EditorState.readOnly.of(true));
    expect(pythonForToComprehensionIntentions(readOnly)).toEqual([]);
  });

  it("is labelled like PyCharm and registered with the Python intentions", () => {
    const cases = [
      ["result = []\nfor ¦x in items:\n    result.append(x)\n", "python.forLoopToListComprehension", LIST],
      ["result = set()\nfor ¦x in items:\n    result.add(x)\n", "python.forLoopToSetComprehension", SET],
      ["result = {}\nfor ¦k, v in pairs:\n    result[k] = v\n", "python.forLoopToDictComprehension", DICT],
    ] as const;
    for (const [code, id, label] of cases) {
      const view = mount(code);
      const [intention] = pythonForToComprehensionIntentions(view);
      expect(intention).toMatchObject({ id, label, icon: "bulb" });
      const registered = languageSemantics("python")!.intentions!(view);
      expect(registered.map((item) => item.id)).toContain(id);
      expect(registered.map((item) => item.label)).toContain(label);
    }
  });

  it("puts the caret at the start of the rewritten statement", () => {
    const view = mount("x = 1\nresult = []\nfor ¦x in items:\n    result.append(x)\n");
    const [intention] = pythonForToComprehensionIntentions(view);
    expect(intention).toBeDefined();
    intention!.run();
    expect(view.state.selection.main).toMatchObject({ from: 6, to: 6 });
    expect(view.state.doc.toString()).toBe("x = 1\nresult = [x for x in items]\n");
  });

  it("does nothing when the loop moved or stopped being convertible before it runs", () => {
    const moved = mount("result = []\nfor ¦x in items:\n    result.append(x)\n");
    const [first] = pythonForToComprehensionIntentions(moved);
    moved.dispatch({ changes: { from: 0, insert: "y = 1\n" } });
    first!.run();
    expect(moved.state.doc.toString()).toBe("y = 1\nresult = []\nfor x in items:\n    result.append(x)\n");

    const changed = mount("result = []\nfor ¦x in items:\n    result.append(x)\n");
    const [stale] = pythonForToComprehensionIntentions(changed);
    changed.dispatch({ changes: { from: changed.state.doc.length, insert: "print(x)\n" } });
    stale!.run();
    expect(changed.state.doc.toString()).toBe("result = []\nfor x in items:\n    result.append(x)\nprint(x)\n");
  });
});

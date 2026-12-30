import { afterEach, describe, expect, it } from "vitest";
import { indentUnit } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import { pythonComprehensionIntentions } from "./comprehension";
import "./index";

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
const views: EditorView[] = [];
const LIST = "Convert list comprehension to for loop";
const SET = "Convert set comprehension to for loop";
const DICT = "Convert dictionary comprehension to for loop";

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

const offered = (marked: string, context = ctx) => pythonComprehensionIntentions(mount(marked, context)).length > 0;

/** The document after the conversion at `¦` with `label`, or null when none is offered. */
function convertWith(label: string, marked: string, unit = "    ", extra: Extension = []): string | null {
  const view = mount(marked, ctx, unit, extra);
  const [intention] = pythonComprehensionIntentions(view);
  if (!intention) return null;
  expect(intention.label).toBe(label);
  intention.run();
  // sliceDoc joins lines with the state's line break, so CRLF files keep \r\n.
  return view.state.sliceDoc();
}

/** The document after the list comprehension conversion at `¦`, or null when none is offered. */
const convert = (marked: string, unit = "    ", extra: Extension = []) => convertWith(LIST, marked, unit, extra);

describe("Convert list comprehension to for loop", () => {
  it("rewrites an assignment with a filter into a for loop", () => {
    const expected = "result = []\nfor x in items:\n    if x > 0:\n        result.append(x * 2)\n";
    expect(convert("result = [x * 2 for x in ¦items if x > 0]\n")).toBe(expected);
    expect(convert("result = [x * 2 ¦for x in items if x > 0]\n")).toBe(expected);
    expect(convert("result = [x * 2 for x in items if x > 0¦]\n")).toBe(expected);
    expect(convert("result = [x * 2 for x in items if x > 0]¦\n")).toBe(expected);
  });

  it("handles multiple for clauses", () => {
    expect(convert("pairs = [(x, y) for x in ¦xs for y in ys]\n")).toBe(
      "pairs = []\nfor x in xs:\n    for y in ys:\n        pairs.append((x, y))\n",
    );
  });

  it("handles multiple if clauses", () => {
    expect(convert("result = [x for x in ¦items if x > 0 if x < 10]\n")).toBe(
      "result = []\nfor x in items:\n    if x > 0:\n        if x < 10:\n            result.append(x)\n",
    );
  });

  it("nests for and if clauses in source order", () => {
    expect(convert("result = [x + y for x in ¦a if x for y in b if y]\n")).toBe(
      [
        "result = []",
        "for x in a:",
        "    if x:",
        "        for y in b:",
        "            if y:",
        "                result.append(x + y)",
        "",
      ].join("\n"),
    );
  });

  it("keeps the indentation inside a function and the following statements", () => {
    expect(convert("def f(items):\n    result = [x * 2 for x in ¦items if x > 0]\n    return result\n")).toBe(
      [
        "def f(items):",
        "    result = []",
        "    for x in items:",
        "        if x > 0:",
        "            result.append(x * 2)",
        "    return result",
        "",
      ].join("\n"),
    );
  });

  it("uses the configured indent unit", () => {
    expect(convert("def f():\n\tresult = [x for x in ¦items]\n", "\t")).toBe(
      "def f():\n\tresult = []\n\tfor x in items:\n\t\tresult.append(x)\n",
    );
    expect(convert("def f():\n  result = [x for x in ¦items]\n", "  ")).toBe(
      "def f():\n  result = []\n  for x in items:\n    result.append(x)\n",
    );
  });

  it("puts the caret at the start of the rewritten statement", () => {
    const view = mount("x = 1\nresult = [x for x in ¦items]\n");
    const [intention] = pythonComprehensionIntentions(view);
    expect(intention).toBeDefined();
    intention!.run();
    expect(view.state.selection.main).toMatchObject({ from: 6, to: 6 });
    expect(view.state.doc.toString()).toBe("x = 1\nresult = []\nfor x in items:\n    result.append(x)\n");
  });

  it("keeps tuple targets and the exact operand text", () => {
    expect(convert("result = [x  *  2 for x in  ¦data[ 0 ] if x  >  0]\n")).toBe(
      "result = []\nfor x in data[ 0 ]:\n    if x  >  0:\n        result.append(x  *  2)\n",
    );
    expect(convert("result = [k for k, v in ¦pairs if v > 0]\n")).toBe(
      "result = []\nfor k, v in pairs:\n    if v > 0:\n        result.append(k)\n",
    );
  });

  it("keeps a member target", () => {
    expect(convert("self.items = [x for x in ¦items]\n")).toBe(
      "self.items = []\nfor x in items:\n    self.items.append(x)\n",
    );
  });

  it("preserves a multiline comprehension", () => {
    expect(convert("result = [\n    x * 2\n    for x in ¦items\n    if x > 0\n]\n")).toBe(
      "result = []\nfor x in items:\n    if x > 0:\n        result.append(x * 2)\n",
    );
  });

  it("keeps a trailing comment on the assignment", () => {
    expect(convert("result = [x for x in ¦items]  # note\n")).toBe(
      "result = []  # note\nfor x in items:\n    result.append(x)\n",
    );
    expect(convert("def f():\n    result = [x for x in ¦items]  # why\n    return result\n")).toBe(
      "def f():\n    result = []  # why\n    for x in items:\n        result.append(x)\n    return result\n",
    );
    expect(convert("result = [\n    x\n    for x in ¦items\n]  # note\n")).toBe(
      "result = []  # note\nfor x in items:\n    result.append(x)\n",
    );
  });

  it("keeps CRLF line breaks", () => {
    expect(convert("result = [x for x in ¦items]\r\nnext = 1\r\n", "    ", EditorState.lineSeparator.of("\r\n"))).toBe(
      "result = []\r\nfor x in items:\r\n    result.append(x)\r\nnext = 1\r\n",
    );
  });

  it("converts the topmost comprehension when the caret is in a nested one", () => {
    expect(convert("result = [[y for y in ¦row] for row in grid]\n")).toBe(
      "result = []\nfor row in grid:\n    result.append([y for y in row])\n",
    );
    expect(offered("result = (y for y in [x ¦for x in items])\n")).toBe(false);
  });

  it("is not offered when the comprehension reads the variable it is assigned to", () => {
    expect(offered("items = [x * 2 for x in ¦items]\n")).toBe(false);
    expect(offered("self.items = [x for x in ¦self.items if x]\n")).toBe(false);
    expect(offered("x = [x for x in ¦items]\n")).toBe(false);
    expect(offered("items = [x for x in ¦other.items]\n")).toBe(true);
  });

  it("puts parentheses around an operand split over lines", () => {
    expect(convert("result = [\n    x\n    for x in ¦items\n    if x > 0\n    and x < 9\n]\n")).toBe(
      "result = []\nfor x in items:\n    if (x > 0\n    and x < 9):\n        result.append(x)\n",
    );
  });

  it("is not offered for generator comprehensions", () => {
    expect(offered("result = (x ¦for x in items)\n")).toBe(false);
  });

  it("is not offered for tuple or multiple assignment targets", () => {
    for (const code of [
      "a, b = [x ¦for x in items]\n",
      "(a, b) = [x ¦for x in items]\n",
      "[a, b] = [x ¦for x in items]\n",
      "*a, b = [x ¦for x in items]\n",
    ])
      expect(convert(code), code).toBeNull();
  });

  it("is not offered for chained or annotated assignments", () => {
    for (const code of [
      "a = b = [x ¦for x in items]\n",
      "a = [x ¦for x in items] = c\n",
      "a: list[int] = [x ¦for x in items]\n",
    ])
      expect(convert(code), code).toBeNull();
  });

  it("is not offered when the comprehension is only part of the value", () => {
    for (const code of [
      "result = 1 + [x ¦for x in items]\n",
      "result = [x ¦for x in items] + [1]\n",
      "result = f([x ¦for x in items])\n",
      "result = ([x ¦for x in items])\n",
      "result = [x ¦for x in items] if c else []\n",
      "[x ¦for x in items]\n",
    ])
      expect(convert(code), code).toBeNull();
  });

  it("is not offered for async comprehensions", () => {
    expect(convert("result = [x ¦async for x in items]\n")).toBeNull();
    expect(convert("async def f():\n    result = [x ¦async for x in items]\n")).toBeNull();
  });

  it("is not offered when the comprehension contains a comment", () => {
    for (const code of [
      "result = [x\n    ¦for x in items  # why\n]\n",
      "result = [\n    x  # why\n    for x in ¦items\n]\n",
    ])
      expect(convert(code), code).toBeNull();
  });

  it("is not offered when the statement shares its line or is incomplete", () => {
    for (const code of [
      "if c: result = [x ¦for x in items]\n",
      "y = 1; result = [x ¦for x in items]\n",
      "result = [x ¦for x in items]; y = 1\n",
      "if c: \\\n    result = [x ¦for x in items]\n",
      "y = 1; \\\nresult = [x ¦for x in items]\n",
      "result = [x ¦for x in]\n",
      "result = [x ¦for x in items\n",
      "result = [x ¦for x in items if]\n",
    ])
      expect(convert(code), code).toBeNull();
  });

  it("needs the caret inside the comprehension, an editable Python file and an empty selection", () => {
    expect(offered("result = [x ¦for x in items]\n")).toBe(true);
    expect(offered("¦result = [x for x in items]\n")).toBe(false);
    expect(offered("result ¦= [x for x in items]\n")).toBe(false);
    expect(offered("result = [x for x in items]\n¦next = 1\n")).toBe(false);
    expect(offered("result = [x for x in items]  ¦# note\n")).toBe(false);
    expect(offered("result = [x ¦for x in items]\n", { ...ctx, readOnly: true })).toBe(false);
    expect(offered("result = [x ¦for x in items]\n", { ...ctx, uiMode: "Ruby" })).toBe(false);
    const selected = mount("result = [x ¦for x in items]\n");
    selected.dispatch({ selection: { anchor: 10, head: 13 } });
    expect(pythonComprehensionIntentions(selected)).toEqual([]);
    const readOnly = mount("result = [x ¦for x in items]\n", ctx, "    ", EditorState.readOnly.of(true));
    expect(pythonComprehensionIntentions(readOnly)).toEqual([]);
  });

  it("is labelled like PyCharm and registered with the Python intentions", () => {
    const view = mount("result = [x ¦for x in items]\n");
    const [intention] = pythonComprehensionIntentions(view);
    expect(intention).toMatchObject({ id: "python.comprehensionToFor", label: LIST, icon: "bulb" });
    const registered = languageSemantics("python")!.intentions!(view);
    expect(registered.map((item) => item.id)).toContain("python.comprehensionToFor");
    expect(registered.map((item) => item.label)).toContain(LIST);
  });

  it("does nothing when the statement moved or the caret left it before it runs", () => {
    const moved = mount("result = [x ¦for x in items]\n");
    const [first] = pythonComprehensionIntentions(moved);
    moved.dispatch({ changes: { from: 0, insert: "y = 1\n" } });
    first!.run();
    expect(moved.state.doc.toString()).toBe("y = 1\nresult = [x for x in items]\n");

    const left = mount("result = [x ¦for x in items]\ny = 1\n");
    const [second] = pythonComprehensionIntentions(left);
    left.dispatch({ selection: { anchor: left.state.doc.length - 1 } });
    second!.run();
    expect(left.state.doc.toString()).toBe("result = [x for x in items]\ny = 1\n");
  });
});

describe("Convert set comprehension to for loop", () => {
  it("rewrites an assignment with a filter into a for loop", () => {
    const expected = "result = set()\nfor x in items:\n    if x > 0:\n        result.add(x * 2)\n";
    expect(convertWith(SET, "result = {x * 2 for x in ¦items if x > 0}\n")).toBe(expected);
    expect(convertWith(SET, "result = {x * 2 ¦for x in items if x > 0}\n")).toBe(expected);
    expect(convertWith(SET, "result = {x * 2 for x in items if x > 0¦}\n")).toBe(expected);
    expect(convertWith(SET, "result = {x * 2 for x in items if x > 0}¦\n")).toBe(expected);
  });

  it("nests for and if clauses in source order", () => {
    expect(convertWith(SET, "result = {x + y for x in ¦a if x for y in b if y}\n")).toBe(
      [
        "result = set()",
        "for x in a:",
        "    if x:",
        "        for y in b:",
        "            if y:",
        "                result.add(x + y)",
        "",
      ].join("\n"),
    );
  });

  it("keeps the indentation inside a function and the following statements", () => {
    expect(convertWith(SET, "def f(items):\n    result = {x * 2 for x in ¦items if x > 0}\n    return result\n")).toBe(
      [
        "def f(items):",
        "    result = set()",
        "    for x in items:",
        "        if x > 0:",
        "            result.add(x * 2)",
        "    return result",
        "",
      ].join("\n"),
    );
  });

  it("uses the configured indent unit", () => {
    expect(convertWith(SET, "def f():\n\tresult = {x for x in ¦items}\n", "\t")).toBe(
      "def f():\n\tresult = set()\n\tfor x in items:\n\t\tresult.add(x)\n",
    );
    expect(convertWith(SET, "def f():\n  result = {x for x in ¦items}\n", "  ")).toBe(
      "def f():\n  result = set()\n  for x in items:\n    result.add(x)\n",
    );
  });

  it("keeps tuple targets, the exact operand text and a member target", () => {
    expect(convertWith(SET, "result = {x  *  2 for x in  ¦data[ 0 ] if x  >  0}\n")).toBe(
      "result = set()\nfor x in data[ 0 ]:\n    if x  >  0:\n        result.add(x  *  2)\n",
    );
    expect(convertWith(SET, "self.items = {x for x in ¦items}\n")).toBe(
      "self.items = set()\nfor x in items:\n    self.items.add(x)\n",
    );
  });

  it("preserves a multiline comprehension and a trailing comment", () => {
    expect(convertWith(SET, "result = {\n    x * 2\n    for x in ¦items\n    if x > 0\n}\n")).toBe(
      "result = set()\nfor x in items:\n    if x > 0:\n        result.add(x * 2)\n",
    );
    expect(convertWith(SET, "result = {x for x in ¦items}  # note\n")).toBe(
      "result = set()  # note\nfor x in items:\n    result.add(x)\n",
    );
  });

  it("puts parentheses around an operand split over lines", () => {
    expect(convertWith(SET, "result = {\n    x\n    for x in ¦items\n    if x > 0\n    and x < 9\n}\n")).toBe(
      "result = set()\nfor x in items:\n    if (x > 0\n    and x < 9):\n        result.add(x)\n",
    );
  });

  it("keeps CRLF line breaks", () => {
    expect(
      convertWith(SET, "result = {x for x in ¦items}\r\nnext = 1\r\n", "    ", EditorState.lineSeparator.of("\r\n")),
    ).toBe("result = set()\r\nfor x in items:\r\n    result.add(x)\r\nnext = 1\r\n");
  });

  it("converts the outer set comprehension when the caret is in a nested one", () => {
    expect(convertWith(SET, "result = {y for y in [x ¦for x in items]}\n")).toBe(
      "result = set()\nfor y in [x for x in items]:\n    result.add(y)\n",
    );
  });

  it("is labelled like PyCharm and registered with the Python intentions", () => {
    const view = mount("result = {x ¦for x in items}\n");
    const [intention] = pythonComprehensionIntentions(view);
    expect(intention).toMatchObject({ id: "python.comprehensionToFor", label: SET, icon: "bulb" });
    const registered = languageSemantics("python")!.intentions!(view);
    expect(registered.map((item) => item.id)).toContain("python.comprehensionToFor");
    expect(registered.map((item) => item.label)).toContain(SET);
  });

  it("is not offered when the comprehension reads the variable it is assigned to", () => {
    for (const code of [
      "items = {x for x in ¦items}\n",
      "self.items = {x for x in ¦self.items if x}\n",
      "x = {x for x in ¦items}\n",
    ])
      expect(offered(code), code).toBe(false);
    expect(offered("items = {x for x in ¦other.items}\n")).toBe(true);
  });

  it("is not offered when assigned to set", () => {
    expect(offered("set = {x for x in ¦items}\n")).toBe(false);
  });

  it("is not offered when part of the value, annotated, chained or not an assignment", () => {
    for (const code of [
      "result = 1 + {x ¦for x in items}\n",
      "result = {x ¦for x in items} | other\n",
      "result = ({x ¦for x in items})\n",
      "result: set[int] = {x ¦for x in items}\n",
      "a = result = {x ¦for x in items}\n",
      "a, b = {x ¦for x in items}\n",
      "{x ¦for x in items}\n",
    ])
      expect(convertWith(SET, code), code).toBeNull();
  });

  it("is not offered for comments, starred elements or async comprehensions", () => {
    for (const code of [
      "result = {x\n    ¦for x in items  # why\n}\n",
      "result = {*x ¦for x in items}\n",
      "result = {x ¦async for x in items}\n",
      "result = {x ¦for x in}\n",
      "result = {x ¦for x in items\n",
    ])
      expect(convertWith(SET, code), code).toBeNull();
  });
});

describe("Convert dictionary comprehension to for loop", () => {
  it("rewrites an assignment with a filter into a for loop", () => {
    expect(convertWith(DICT, "result = {k: v * 2 for k, v in ¦items if v > 0}\n")).toBe(
      "result = {}\nfor k, v in items:\n    if v > 0:\n        result[k] = v * 2\n",
    );
  });

  it("keeps key and value expressions as written", () => {
    expect(convertWith(DICT, "result = {keys[ 0 ]:  values[ 0 ]  +  1 for keys, values in ¦pairs}\n")).toBe(
      "result = {}\nfor keys, values in pairs:\n    result[keys[ 0 ]] = values[ 0 ]  +  1\n",
    );
    expect(convertWith(DICT, "result = {k: a if c else b for k, a, b, c in ¦rows}\n")).toBe(
      "result = {}\nfor k, a, b, c in rows:\n    result[k] = a if c else b\n",
    );
    expect(convertWith(DICT, "result = {k[0]: v for k, v in ¦items if v}\n")).toBe(
      "result = {}\nfor k, v in items:\n    if v:\n        result[k[0]] = v\n",
    );
  });

  it("nests for and if clauses in source order", () => {
    expect(convertWith(DICT, "result = {k: v for k, v in ¦items if v for k2, v2 in other if v2}\n")).toBe(
      [
        "result = {}",
        "for k, v in items:",
        "    if v:",
        "        for k2, v2 in other:",
        "            if v2:",
        "                result[k] = v",
        "",
      ].join("\n"),
    );
  });

  it("keeps the indentation inside a function and the following statements", () => {
    expect(convertWith(DICT, "def f(items):\n    result = {k: v for k, v in ¦items if v}\n    return result\n")).toBe(
      [
        "def f(items):",
        "    result = {}",
        "    for k, v in items:",
        "        if v:",
        "            result[k] = v",
        "    return result",
        "",
      ].join("\n"),
    );
  });

  it("uses the configured indent unit", () => {
    expect(convertWith(DICT, "def f():\n\tresult = {k: v for k, v in ¦items}\n", "\t")).toBe(
      "def f():\n\tresult = {}\n\tfor k, v in items:\n\t\tresult[k] = v\n",
    );
    expect(convertWith(DICT, "def f():\n  result = {k: v for k, v in ¦items}\n", "  ")).toBe(
      "def f():\n  result = {}\n  for k, v in items:\n    result[k] = v\n",
    );
  });

  it("keeps a member target", () => {
    expect(convertWith(DICT, "self.items = {k: v for k, v in ¦items}\n")).toBe(
      "self.items = {}\nfor k, v in items:\n    self.items[k] = v\n",
    );
  });

  it("preserves a multiline comprehension and a trailing comment", () => {
    expect(convertWith(DICT, "result = {\n    k: v * 2\n    for k, v in ¦items\n    if v > 0\n}\n")).toBe(
      "result = {}\nfor k, v in items:\n    if v > 0:\n        result[k] = v * 2\n",
    );
    expect(convertWith(DICT, "result = {k: v for k, v in ¦items}  # note\n")).toBe(
      "result = {}  # note\nfor k, v in items:\n    result[k] = v\n",
    );
  });

  it("puts parentheses around operands split over lines", () => {
    expect(
      convertWith(DICT, "result = {\n    k: v + 1\n    for k, v in ¦items\n    if v > 0\n    and v < 9\n}\n"),
    ).toBe("result = {}\nfor k, v in items:\n    if (v > 0\n    and v < 9):\n        result[k] = v + 1\n");
    expect(convertWith(DICT, "result = {\n    k: v +\n    1\n    for k, v in ¦items\n}\n")).toBe(
      "result = {}\nfor k, v in items:\n    result[k] = (v +\n    1)\n",
    );
  });

  it("keeps CRLF line breaks", () => {
    expect(
      convertWith(
        DICT,
        "result = {k: v for k, v in ¦items}\r\nnext = 1\r\n",
        "    ",
        EditorState.lineSeparator.of("\r\n"),
      ),
    ).toBe("result = {}\r\nfor k, v in items:\r\n    result[k] = v\r\nnext = 1\r\n");
  });

  it("is labelled like PyCharm and registered with the Python intentions", () => {
    const view = mount("result = {k: v ¦for k, v in items}\n");
    const [intention] = pythonComprehensionIntentions(view);
    expect(intention).toMatchObject({ id: "python.comprehensionToFor", label: DICT, icon: "bulb" });
    const registered = languageSemantics("python")!.intentions!(view);
    expect(registered.map((item) => item.id)).toContain("python.comprehensionToFor");
    expect(registered.map((item) => item.label)).toContain(DICT);
  });

  it("is not offered when the comprehension reads the variable it is assigned to", () => {
    for (const code of [
      "items = {k: v for k, v in ¦items}\n",
      "self.items = {k: v for k, v in ¦self.items if v}\n",
      "x = {k: x for k, v in ¦items}\n",
      "k = {k: v for k, v in ¦items}\n",
    ])
      expect(offered(code), code).toBe(false);
    expect(offered("items = {k: v for k, v in ¦other.items}\n")).toBe(true);
  });

  it("is not offered when part of the value, annotated, chained or not an assignment", () => {
    for (const code of [
      "result = 1 + {k: v ¦for k, v in items}\n",
      "result = {k: v ¦for k, v in items}.copy()\n",
      "result = ({k: v ¦for k, v in items})\n",
      "result: dict[str, int] = {k: v ¦for k, v in items}\n",
      "a = result = {k: v ¦for k, v in items}\n",
      "a, b = {k: v ¦for k, v in items}\n",
      "{k: v ¦for k, v in items}\n",
    ])
      expect(convertWith(DICT, code), code).toBeNull();
  });

  it("is not offered for comments, unpacked entries or async comprehensions", () => {
    for (const code of [
      "result = {k: v\n    ¦for k, v in items  # why\n}\n",
      "result = {**d ¦for d in items}\n",
      "result = {k: v ¦async for k, v in items}\n",
      "result = {k: v ¦for k, v in}\n",
      "result = {k: ¦for k, v in items}\n",
      "result = {k: v ¦for k, v in items\n",
    ])
      expect(convertWith(DICT, code), code).toBeNull();
  });
});

describe("Loop variables of a comprehension converted to a for loop", () => {
  const COMP = "r = [x for x in ¦xs]";
  const inFunction = (params: string, ...lines: string[]) =>
    [`def f(${params}):`, ...lines.map((line) => `    ${line}`), ""].join("\n");

  it("is not offered when the variable is read after the statement", () => {
    for (const source of [
      `x = 1\n${COMP}\nprint(x)\n`,
      inFunction("x, xs", COMP, "return x, r"),
      inFunction("x, xs", COMP, "x += 1"),
      inFunction("x, xs", COMP, "return f'{x}'"),
      inFunction("x, xs", COMP, "del x"),
      inFunction("x, xs", COMP, "return [y for y in x]"),
      inFunction("x, xs", COMP, "return [x for x in x]"),
      inFunction("x, xs", COMP, "for x in x:", "    pass"),
      inFunction("x, xs", COMP, "return g(x=x)"),
      inFunction("x, xs", COMP, "def g(y=x):", "    return y"),
      inFunction("k, d", "r = {k: v for k, v in ¦d}", "return r, k"),
      inFunction("k, d", "r = {k for a in d for k in ¦a}", "return r, k"),
    ])
      expect(offered(source), source).toBe(false);
  });

  it("is not offered when only some paths give the variable a new value first", () => {
    for (const lines of [
      ["if r:", "    x = 1", "print(x)"],
      ["for x in r:", "    pass", "print(x)"],
      ["for x in r:", "    pass", "else:", "    print(x)"],
      ["try:", "    x = g()", "except E:", "    print(x)"],
      ["x: int", "print(x)"],
      ["x = x + 1"],
    ])
      expect(offered(inFunction("x, xs", COMP, ...lines)), lines.join("\n")).toBe(false);
  });

  it("is not offered when a function or lambda that may run later reads the variable", () => {
    expect(offered(`x = 1\ndef g():\n    return x\n${COMP}\n`)).toBe(false);
    expect(offered(inFunction("x, xs", "g = lambda: x", COMP, "return g()"))).toBe(false);
    expect(offered(inFunction("x, xs", COMP, "x = 2", "return lambda: x"))).toBe(false);
  });

  it("is not offered when a surrounding loop reads the variable again", () => {
    expect(offered(inFunction("x, xs", "for i in xs:", "    print(x)", `    ${COMP}`))).toBe(false);
    expect(offered(inFunction("x, xs", "while x:", `    ${COMP}`))).toBe(false);
    expect(offered(inFunction("xs", "for x in xs:", "    while g():", "        print(x)", `        ${COMP}`))).toBe(
      false,
    );
  });

  it("is not offered when the loop would make an outer name local or rebind a global one", () => {
    expect(offered(inFunction("xs", "print(x)", COMP))).toBe(false);
    expect(offered(inFunction("", "r = [x for x in ¦x]"))).toBe(false);
    expect(offered(inFunction("xs", "global x", COMP))).toBe(false);
  });

  it("is not offered directly in a class body", () => {
    expect(offered(`class Color(Enum):\n    ${COMP}\n`)).toBe(false);
    expect(offered(`class A:\n    if xs:\n        ${COMP}\n`)).toBe(false);
    expect(offered(`class A:\n    def f(self, xs):\n        ${COMP}\n`)).toBe(true);
  });

  it("is not offered when the target would change from one item to the next", () => {
    for (const statement of [
      "d[x] = [x for x in ¦xs]",
      "d[x].items = [x for x in ¦xs]",
      "d[next(ids)] = [x for x in ¦xs]",
      "d[k] = [x for x in ¦d.values()]",
      "self.d[k] = {x for x in ¦self.d}",
      "a[:] = [x for x in ¦xs]",
      "a[1:n] = [x for x in ¦xs]",
    ])
      expect(offered(`${statement}\n`), statement).toBe(false);
    expect(convert("self.d[k] = [x for x in ¦self.xs]\n")).toBe(
      "self.d[k] = []\nfor x in self.xs:\n    self.d[k].append(x)\n",
    );
  });

  it("is offered when every other use of the name has its own value", () => {
    for (const lines of [
      ["x = 1", "print(x)", COMP],
      [COMP, "s = [x for x in r]"],
      [COMP, "return any(x for x in r)"],
      [COMP, "return sorted(r, key=lambda x: -x)"],
      [COMP, "for x in r:", "    print(x)"],
      [COMP, "x = 1", "if r:", "    print(x)"],
      [COMP, "import x", "print(x)"],
      [COMP, "with g() as x:", "    print(x)"],
      [COMP, "try:", "    g()", "except E as x:", "    print(x)"],
      [COMP, "match r:", "    case [x]:", "        print(x)"],
      [COMP, "def g(x):", "    return x"],
      [COMP, "def g():", "    x = 1", "    return x"],
      [COMP, "return g(x=1), r.x"],
      ["r = [(y := x) for x in ¦xs]", "return y"],
      ["for x in xs:", "    print(x)", `    ${COMP}`],
    ])
      expect(offered(inFunction("xs", ...lines)), lines.join("\n")).toBe(true);
    expect(offered(`def g(x):\n    return x\n${COMP}\n`)).toBe(true);
    // A default value is evaluated outside the function, here the only thing in the file.
    expect(offered(`def f(xs, n=x):\n    ${COMP}\n`)).toBe(true);
    expect(offered(`def f(xs: x) -> x:\n    ${COMP}`)).toBe(true);
    // Another function's variables are its own.
    expect(offered(`def g():\n    x = 1\n    return x\ndef f(xs):\n    ${COMP}\n`)).toBe(true);
  });
});

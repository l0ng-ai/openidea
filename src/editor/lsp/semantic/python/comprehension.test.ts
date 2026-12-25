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
const LABEL = "Convert list comprehension to for loop";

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

/** The document after the conversion at `¦`, or null when none is offered. */
function convert(marked: string, unit = "    ", extra: Extension = []): string | null {
  const view = mount(marked, ctx, unit, extra);
  const [intention] = pythonComprehensionIntentions(view);
  if (!intention) return null;
  expect(intention.label).toBe(LABEL);
  intention.run();
  // sliceDoc joins lines with the state's line break, so CRLF files keep \r\n.
  return view.state.sliceDoc();
}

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
    expect(offered("result = {y for y in [x ¦for x in items]}\n")).toBe(false);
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

  it("is not offered for set, dict and generator comprehensions", () => {
    for (const code of [
      "result = {x ¦for x in items}\n",
      "result = {x: x ¦for x in items}\n",
      "result = (x ¦for x in items)\n",
    ])
      expect(offered(code), code).toBe(false);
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
    expect(intention).toMatchObject({ id: "python.comprehensionToFor", label: LABEL, icon: "bulb" });
    const registered = languageSemantics("python")!.intentions!(view);
    expect(registered.map((item) => item.id)).toContain("python.comprehensionToFor");
    expect(registered.map((item) => item.label)).toContain(LABEL);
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

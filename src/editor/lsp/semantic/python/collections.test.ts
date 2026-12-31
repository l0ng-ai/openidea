import { afterEach, describe, expect, it } from "vitest";
import { history, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import { pythonCollectionIntentions } from "./collections";
import "./index";

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** `doc` with the caret at `|`. */
function mount(marked: string, context: EditorDocContext = ctx) {
  const anchor = marked.indexOf("|");
  const state = completedSyntaxState(
    EditorState.create({
      doc: marked.slice(0, anchor) + marked.slice(anchor + 1),
      selection: { anchor },
      extensions: [python, lspDoc.of(context), history()],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

const labels = (marked: string) => pythonCollectionIntentions(mount(marked)).map((i) => i.label);

function convert(marked: string, to: "list" | "tuple" | "set"): string {
  const view = mount(marked);
  const found = pythonCollectionIntentions(view).find((i) => i.id === `python.convertCollection.${to}`);
  expect(found, `${marked} to ${to}`).toBeDefined();
  found!.run();
  return view.state.doc.toString();
}

describe("Python Convert collection intention", () => {
  it("offers the two other kinds", () => {
    expect(labels("x = [1|, 2]\n")).toEqual(["Convert list to tuple", "Convert list to set"]);
    expect(labels("x = (1|, 2)\n")).toEqual(["Convert tuple to list", "Convert tuple to set"]);
    expect(labels("x = {1|, 2}\n")).toEqual(["Convert set to list", "Convert set to tuple"]);
  });

  it("changes the brackets and nothing else", () => {
    expect(convert("x = [1|, 2]\n", "tuple")).toBe("x = (1, 2)\n");
    expect(convert("x = [1|, 2]\n", "set")).toBe("x = {1, 2}\n");
    expect(convert("x = (1|, 2)\n", "list")).toBe("x = [1, 2]\n");
    expect(convert("x = {*a, 2|,}\n", "tuple")).toBe("x = (*a, 2,)\n");
    expect(convert("x = [\n    1,  # (one)\n    |2,  # two]\n]\n", "tuple")).toBe(
      "x = (\n    1,  # (one)\n    2,  # two]\n)\n",
    );
  });

  it("adds the comma of a one-element tuple and removes it", () => {
    expect(convert("x = [|1]\n", "tuple")).toBe("x = (1,)\n");
    expect(convert("x = [|1,]\n", "tuple")).toBe("x = (1,)\n");
    expect(convert("x = {|*a}\n", "tuple")).toBe("x = (*a,)\n");
    expect(convert("x = [\n    |1  # one, only\n]\n", "tuple")).toBe("x = (\n    1,  # one, only\n)\n");
    expect(convert("x = (|1,)\n", "list")).toBe("x = [1]\n");
    expect(convert("x = (|1 , )\n", "set")).toBe("x = {1}\n");
    expect(convert("x = (\n    |1,\n)\n", "list")).toBe("x = [\n    1,\n]\n");
    expect(convert("x = (|1,  # one\n)\n", "list")).toBe("x = [1,  # one\n]\n");
    expect(convert("x = [|f(1, 2)]\n", "tuple")).toBe("x = (f(1, 2),)\n");
  });

  it("converts an empty list or tuple, but not to {}", () => {
    expect(labels("x = [|]\n")).toEqual(["Convert list to tuple"]);
    expect(convert("x = [|]\n", "tuple")).toBe("x = ()\n");
    expect(labels("x = (|)\n")).toEqual(["Convert tuple to list"]);
  });

  it("takes the innermost literal, with the caret on either bracket too", () => {
    expect(convert("x = [(1, |2), 3]\n", "list")).toBe("x = [[1, 2], 3]\n");
    expect(convert("x = [(1, 2), |3]\n", "tuple")).toBe("x = ((1, 2), 3)\n");
    expect(convert("x = |[1, 2]\n", "tuple")).toBe("x = (1, 2)\n");
    expect(convert("x = [1, 2]|\n", "tuple")).toBe("x = (1, 2)\n");
    expect(convert("f([1, 'a|b'])\n", "tuple")).toBe("f((1, 'ab'))\n");
  });

  it("doesn't offer a set for elements that can't be in one", () => {
    expect(labels("x = [[1], 2|]\n")).toEqual(["Convert list to tuple"]);
    expect(labels("x = ({'a': 1}, 2|)\n")).toEqual(["Convert tuple to list"]);
    expect(labels("x = ([i for i in y], 2|)\n")).toEqual(["Convert tuple to list"]);
    expect(labels("x = [(1, [2]), 3|]\n")).toEqual(["Convert list to tuple"]);
    expect(labels("x = [([1]), 3|]\n")).toEqual(["Convert list to tuple"]);
    expect(labels("x = [*[1], (2, 3), 4|]\n")).toContain("Convert list to set");
  });

  it("keeps a dictionary key or a set element hashable", () => {
    expect(labels("x = {(1, 2|): 3}\n")).toEqual([]);
    expect(labels("x = {((1, 2|), 3): 4}\n")).toEqual([]);
    expect(labels("x = {(1, 2|), (3, 4)}\n")).toEqual([]);
    expect(labels("x = {[1, 2|]: 3}\n")).toEqual(["Convert list to tuple"]);
    expect(labels("x = {1: (2, 3|)}\n")).toEqual(["Convert tuple to list", "Convert tuple to set"]);
    expect(labels("x = {*(1, 2|), 3}\n")).toEqual(["Convert tuple to list", "Convert tuple to set"]);
  });

  it("doesn't open an f-string field with a double brace", () => {
    expect(labels("f'{[1|, 2]}'\n")).toEqual(["Convert list to tuple"]);
    expect(convert("f'{x in [1|, 2]}'\n", "set")).toBe("f'{x in {1, 2}}'\n");
  });

  it.each([
    "(a|, b) = c\n",
    "[a, (b|, c)] = d\n",
    "((a|, b)) = c\n",
    "x = (a|, b) = c\n",
    "(a|, b) += c\n",
    "(a|, b), c = d\n",
    "for (a|, b) in c: pass\n",
    "for x, (a|, b) in c: pass\n",
    "x = [a for (a|, b) in c]\n",
    "with x as (a|, b): pass\n",
    "with x as y, z as (a|, b): pass\n",
    "with x as (a|, b), y as z: pass\n",
    "with x as [a, (b|, c)], y as z: pass\n",
    "del (a|, b)\n",
  ])("isn't offered on a target: %s", (marked) => {
    expect(labels(marked)).toEqual([]);
  });

  it.each([
    "for x in (a|, b): pass\n",
    "x = [a for a in (1|, 2)]\n",
    "x = [a for a in b if a in (1|, 2)]\n",
    "d[(1|, 2)] = 3\n",
    "def f(a=(1|, 2)): pass\n",
    "def f(a=(1|, 2), b: int = 3): pass\n",
    "f(a=(1|, 2), b=3)\n",
    "f = lambda a=(1|, 2), b=3: a\n",
    "x: list = (1|, 2)\n",
    "frame[(1|, 2)]\n",
    "with f((1|, 2)) as g: pass\n",
    "x = y, (1|, 2)\n",
  ])("is offered on a value: %s", (marked) => {
    expect(labels(marked)).toEqual(["Convert tuple to list", "Convert tuple to set"]);
  });

  it.each([
    "x: Callable[[int|], str] = f\n",
    "def f() -> Callable[[int|], str]: pass\n",
    "try: pass\nexcept (A|, B): pass\n",
    "try: pass\nexcept ((A|, B), C): pass\n",
    "with (open(a)|, open(b)): pass\n",
    "Handler = Callable[[int|], str]\n",
    "Handler = typing.Callable[[int|], str]\n",
    "type X = dict[str, [int|]]\n",
    "match x:\n    case [1|, 2]: pass\n",
    "x = [i| for i in y]\n",
    "x = [{'a': 1|}]\n",
    "x = (1|)\n",
    "f(1|, 2)\n",
    "a[1|]\n",
    "x = (1|, 2\n",
    "x = [1| 2]\n",
    "# [1|, 2]\n",
  ])("isn't offered on %s", (marked) => {
    expect(labels(marked)).toEqual([]);
  });

  it("isn't offered with a selection or in a read-only file", () => {
    const selected = mount("x = [1|, 2]\n");
    selected.dispatch({ selection: { anchor: 5, head: 6 } });
    expect(pythonCollectionIntentions(selected)).toEqual([]);
    expect(pythonCollectionIntentions(mount("x = [1|, 2]\n", { ...ctx, readOnly: true }))).toEqual([]);
  });

  it("undoes in one step", () => {
    const view = mount("x = [1|]\n");
    pythonCollectionIntentions(view)[0]!.run();
    expect(view.state.doc.toString()).toBe("x = (1,)\n");
    undo(view);
    expect(view.state.doc.toString()).toBe("x = [1]\n");
  });

  it("does nothing when the caret left the literal before the intention ran", () => {
    const view = mount("x = [1|]\ny = [2]\n");
    const [intention] = pythonCollectionIntentions(view);
    view.dispatch({ selection: { anchor: view.state.doc.length - 2 } });
    intention!.run();
    expect(view.state.doc.toString()).toBe("x = [1]\ny = [2]\n");
  });

  it("is registered among Python semantic intentions", () => {
    const view = mount("x = [1|]\n");
    expect(languageSemantics("python")!.intentions!(view).map((intention) => intention.id)).toContain(
      "python.convertCollection.tuple",
    );
  });
});

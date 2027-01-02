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
const LABEL = "Transform explicit iterations with 'yield' into 'yield from' expressions";

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

interface Options {
  readOnly?: boolean;
  stateReadOnly?: boolean;
  uiMode?: string;
  crlf?: boolean;
}

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(
  marked: string,
  { readOnly = false, stateReadOnly = false, uiMode = "Python", crlf = false }: Options = {},
) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode, readOnly };
  const logical = (text: string) => (crlf ? text.replace(/\r\n/g, "\n") : text).length;
  const anchor = logical(parts[0]!);
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: parts.length > 2 ? anchor + logical(parts[1]!) : anchor },
    extensions: [
      python,
      lspDoc.of(ctx),
      ...(stateReadOnly ? [EditorState.readOnly.of(true)] : []),
      ...(crlf ? [EditorState.lineSeparator.of("\r\n")] : []),
    ],
  });
  const view = new EditorView({ state: completedSyntaxState(state) });
  views.push(view);
  return view;
}

const actionOf = (view: EditorView) =>
  (languageSemantics("python")?.intentions?.(view) ?? []).find((i) => i.id === "python.yieldFrom");

/** The code after the action at `¦`, or null when it isn't offered. */
function transformed(marked: string, options: Options = {}): string | null {
  const view = mount(marked, options);
  const action = actionOf(view);
  if (!action) return null;
  void action.run();
  return view.state.sliceDoc();
}

describe("Yield from in Python", () => {
  it.each([
    ["for x in items:\n    yield ¦x\n", "yield from items\n"],
    ["for x in items: yield ¦x\n", "yield from items\n"],
    ["for x in items:\n    yield x¦", "yield from items"],
    ["for x in items:\n    yield ¦x\npass\n", "yield from items\npass\n"],
    [
      "def f():\n    for x in items:\n        yield ¦x\n    return 1\n",
      "def f():\n    yield from items\n    return 1\n",
    ],
  ])("turns %j into yield from", (code, expected) => {
    expect(transformed(code)).toBe(expected);
  });

  it("keeps CRLF line breaks", () => {
    expect(transformed("for x in items:\r\n    yield ¦x\r\npass\r\n", { crlf: true })).toBe(
      "yield from items\r\npass\r\n",
    );
  });

  it("accepts blank lines in the loop", () => {
    expect(transformed("for x in items:\n\n    yield ¦x\n")).toBe("yield from items\n");
    expect(transformed("for x in items:\n¦\n    yield x\n")).toBe("yield from items\n");
  });

  it.each([
    ["¦for x in items:\n    yield x\n", "yield from items\n"],
    ["for ¦x in items:\n    yield x\n", "yield from items\n"],
    ["for x ¦in items:\n    yield x\n", "yield from items\n"],
    ["for x in ¦items:\n    yield x\n", "yield from items\n"],
    ["for x in items¦:\n    yield x\n", "yield from items\n"],
    ["for x in items:¦\n    yield x\n", "yield from items\n"],
    ["for x in items:\n    ¦yield x\n", "yield from items\n"],
    ["for x in items:\n    yield x¦\n", "yield from items\n"],
    ["def f():\n    ¦for x in items:\n        yield x\n", "def f():\n    yield from items\n"],
  ])("offers from %j", (code, expected) => {
    expect(transformed(code)).toBe(expected);
  });

  it.each([
    ["for x in get_items():\n    yield ¦x\n", "yield from get_items()\n"],
    ["for x in get_¦items():\n    yield x\n", "yield from get_items()\n"],
    ["for x in self.items:\n    yield ¦x\n", "yield from self.items\n"],
    ["for x in (a, b):\n    yield ¦x\n", "yield from (a, b)\n"],
    ["for x in a, b:\n    yield ¦x\n", "yield from (a, b)\n"],
    ["for x in [a for a in b]:\n    yield ¦x\n", "yield from [a for a in b]\n"],
    ["for x in (\n    items\n):\n    yield ¦x\n", "yield from (\n    items\n)\n"],
    ["for x in  items :\n    yield ¦x\n", "yield from items\n"],
  ])("keeps the source expression of %j", (code, expected) => {
    expect(transformed(code)).toBe(expected);
  });

  it.each([
    "for x in items:\n    yield ¦y\n",
    "for a, b in items:\n    yield ¦a\n",
    "for (a, b) in items:\n    yield ¦a\n",
    "for (a) in items:\n    yield ¦a\n",
    "for *a, b in items:\n    yield ¦a\n",
    "for x in items:\n    yield ¦from x\n",
    "for x in items:\n    yield from ¦x\n",
    "for x in items:\n    yield ¦f(x)\n",
    "for x in items:\n    yield ¦x.y\n",
    "for x in items:\n    yield ¦(x)\n",
    "for x in items:\n    yield ¦((x))\n",
    "for x in items:\n    yield ¦x[0]\n",
    "for x in items:\n    yield ¦x, y\n",
    "for x in items:\n    yield ¦x,\n",
    "for x in items:\n    yield ¦-x\n",
    "for x in items:\n    yield¦\n",
    "for x in items:\n    yield ¦x\n    pass\n",
    "for x in items:\n    pass\n    yield ¦x\n",
    "for x in items:\n    yield ¦x; pass\n",
    "for x in items:\n    yield x; ¦pass\n",
    "for x in items:\n    yield ¦x\nelse:\n    pass\n",
    "for x in items:\n    yield ¦x\nelse:\n    yield x\n",
    "for x in items:\n    yield x\nelse¦:\n    pass\n",
    "for x in items:\n    yield ¦x  # hi\n",
    "for x in items:  # hi\n    yield ¦x\n",
    "for x in items:\n    # hi\n    yield ¦x\n",
    "for x in (\n    items  # hi\n):\n    yield ¦x\n",
    "for x in items \\\n    :  # hi\n    yield ¦x\n",
    "async for x in items:\n    yield ¦x\n",
    "¦async for x in items:\n    yield x\n",
    "for x in items:\n    if a:\n        yield ¦x\n",
    "for x in items:\n    yield x\n    yield ¦x\n",
    "for x in items:\n    yield ¦x\n    x(\n",
    "for x in items + :\n    yield ¦x\n",
    "for x in (items:\n    yield ¦x\n",
  ])("is not offered on %j", (code) => {
    expect(transformed(code)).toBeNull();
  });

  it("isn't offered in a coroutine, where `yield from` is a syntax error", () => {
    expect(transformed("async def f():\n    for x in items:\n        yield ¦x\n")).toBeNull();
    expect(transformed("async def f():\n    def g():\n        for x in items:\n            yield ¦x\n")).toBe(
      "async def f():\n    def g():\n        yield from items\n",
    );
  });

  it.each([
    "def f():\n    for x in items:\n        yield ¦x\n    print(x)\n",
    "def f():\n    x = None\n    while more(x):\n        for x in items:\n            yield ¦x\n",
    "def f():\n    last = lambda: x\n    for x in items:\n        yield ¦x\n    last()\n",
    "def f():\n    global x\n    for x in items:\n        yield ¦x\n",
    "def f():\n    try:\n        for x in items:\n            yield ¦x\n    except ValueError:\n        print(x)\n",
  ])("isn't offered when other code reads the loop variable: %j", (code) => {
    expect(transformed(code)).toBeNull();
  });

  it("is offered when the name gets a new value before it is read", () => {
    expect(
      transformed("def f():\n    for x in a:\n        yield ¦x\n    for x in b:\n        print(x)\n    # x\n"),
    ).toBe("def f():\n    yield from a\n    for x in b:\n        print(x)\n    # x\n");
    expect(transformed("def f():\n    for x in a:\n        yield ¦x\ndef g(x):\n    return x\n")).toBe(
      "def f():\n    yield from a\ndef g(x):\n    return x\n",
    );
  });

  it("transforms the innermost loop at the caret", () => {
    expect(transformed("for x in items:\n    for y in x:\n        yield ¦y\n")).toBe(
      "for x in items:\n    yield from x\n",
    );
    expect(transformed("for x in items:\n    ¦for y in x:\n        yield y\n")).toBe(
      "for x in items:\n    yield from x\n",
    );
    expect(transformed("¦for x in items:\n    for y in x:\n        yield y\n")).toBeNull();
    expect(transformed("for x in items:\n    for y in x:\n        pass\n    yield ¦x\n")).toBeNull();
  });

  it("keeps comments outside the loop", () => {
    expect(transformed("# keep\nfor x in items:\n    yield ¦x\n")).toBe("# keep\nyield from items\n");
    expect(transformed("for x in items:\n    yield ¦x\n# after\npass\n")).toBe("yield from items\n# after\npass\n");
  });

  it("needs an editable Python file and an empty selection", () => {
    expect(actionOf(mount("for x in items:\n    yield ¦x\n", { readOnly: true }))).toBeUndefined();
    expect(actionOf(mount("for x in items:\n    yield ¦x\n", { stateReadOnly: true }))).toBeUndefined();
    expect(actionOf(mount("for x in items:\n    yield ¦x\n", { uiMode: "Ruby" }))).toBeUndefined();
    expect(actionOf(mount("for x in items:\n    ¦yield x¦\n"))).toBeUndefined();
  });

  it("is labelled like PyCharm and registered with the Python intentions", () => {
    const action = actionOf(mount("for x in items:\n    yield ¦x\n"))!;
    expect(action.label).toBe(LABEL);
    expect(action.icon).toBe("bulb");
  });

  it("recomputes the loop when it runs after the document changes", () => {
    const view = mount("for x in items:\n    yield ¦x\n");
    const action = actionOf(view)!;
    view.dispatch({ changes: { from: 9, to: 14, insert: "other" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("yield from other\n");
  });

  it("does nothing when the loop is gone or no longer simple by the time it runs", () => {
    const gone = mount("for x in items:\n    yield ¦x\n");
    const action = actionOf(gone)!;
    gone.dispatch({ changes: { from: 0, to: gone.state.doc.length, insert: "x()" } });
    void action.run();
    expect(gone.state.doc.toString()).toBe("x()");

    const changed = mount("for x in items:\n    yield ¦x\n");
    const stale = actionOf(changed)!;
    changed.dispatch({
      changes: { from: 0, to: changed.state.doc.length, insert: "for x in items:\n    yield x\n    pass\n" },
    });
    void stale.run();
    expect(changed.state.doc.toString()).toBe("for x in items:\n    yield x\n    pass\n");
  });
});

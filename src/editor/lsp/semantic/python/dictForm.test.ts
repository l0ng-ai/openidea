import { afterEach, describe, expect, it, vi } from "vitest";
import { history, undo } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import { pythonDictFormIntentions } from "./dictForm";
import "./index";

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
const views: EditorView[] = [];

afterEach(() => {
  vi.restoreAllMocks();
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

const offered = (view: EditorView) =>
  (languageSemantics("python")?.intentions?.(view) ?? []).filter((i) => i.id.startsWith("python.convertDict."));

const labels = (marked: string) => offered(mount(marked)).map((i) => i.label);

/** The code after the only conversion at `|`, or null when none is offered. */
function convert(marked: string): string | null {
  const view = mount(marked);
  const found = offered(view);
  if (!found.length) return null;
  expect(found).toHaveLength(1);
  void found[0]!.run();
  return view.state.doc.toString();
}

const LITERAL = "Convert dict literal to dict constructor";
const CONSTRUCTOR = "Convert dict constructor to dict literal";

describe("Python Convert dict literal to dict constructor", () => {
  it.each([
    ["x = {|'a': 3, 'b': 5}\n", "x = dict(a=3, b=5)\n"],
    ['x = {"a": 3|, u"b" : [1, 2],}\n', "x = dict(a=3, b=[1, 2],)\n"],
    ["x = {|}\n", "x = dict()\n"],
    ["x = {'a':1}|\n", "x = dict(a=1)\n"],
    ["x = {|'a': b if c else d, 'e': lambda f: f}\n", "x = dict(a=b if c else d, e=lambda f: f)\n"],
    ["x = {|'match': 1, '_': 2, 'ключ': 3}\n", "x = dict(match=1, _=2, ключ=3)\n"],
    ["def f():\n    return{|'a': 1}\n", "def f():\n    return dict(a=1)\n"],
    ["x = f\"{ {|'a': 1} }\"\n", 'x = f"{ dict(a=1) }"\n'],
  ])("%j", (before, after) => {
    expect(labels(before)).toEqual([LITERAL]);
    expect(convert(before)).toBe(after);
  });

  it("keeps line breaks and comments", () => {
    expect(convert("x = {\n    |'a': 1,  # one: 1\n    # two\n    'b':  # why\n        2,\n}\n")).toBe(
      "x = dict(\n    a=1,  # one: 1\n    # two\n    b=  # why\n        2,\n)\n",
    );
  });

  it.each([
    "x = {|a: 1}\n",
    "x = {|1: 1}\n",
    "x = {|'a': 1, **b}\n",
    "x = {|'a b': 1}\n",
    "x = {|'': 1}\n",
    "x = {|'1a': 1}\n",
    "x = {|'class': 1}\n",
    "x = {|'None': 1}\n",
    "x = {|'__debug__': 1}\n",
    "x = {|b'a': 1}\n",
    "x = {|f'a': 1}\n",
    "x = {|'a' 'b': 1}\n",
    "x = {|'\\x61': 1}\n",
    "x = {|'a': 1, 'a': 2}\n",
    "x = {|'a': k for k in b}\n",
    "x = {|'a', 'b'}\n",
    "x = {|'a': 1, 'b'}\n",
    "x = {|'a': }\n",
    "x = {|'ﬁ': 1}\n",
    "match x:\n    case {|'a': 1}:\n        pass\n",
  ])("isn't offered for %j", (code) => {
    expect(labels(code)).toEqual([]);
  });
});

describe("Python Convert dict constructor to dict literal", () => {
  it.each([
    ["x = dict(|a=3, b=5)\n", "x = {'a': 3, 'b': 5}\n"],
    ["x = di|ct(a = 3, b= [1, 2],)\n", "x = {'a': 3, 'b': [1, 2],}\n"],
    ["x = dict(|)\n", "x = {}\n"],
    ["x = f(dict(a=1)|)\n", "x = f({'a': 1})\n"],
    ["x = dict (|a=(yield), b=not c)\n", "x = {'a': (yield), 'b': not c}\n"],
    ["x = dict(|ﬁ=1)\n", "x = {'fi': 1}\n"],
  ])("%j", (before, after) => {
    expect(labels(before)).toEqual([CONSTRUCTOR]);
    expect(convert(before)).toBe(after);
  });

  it("keeps line breaks and comments", () => {
    expect(convert("x = dict(\n    |a=1,  # one=1\n    # two\n    b  # why\n    =2,\n)\n")).toBe(
      "x = {\n    'a': 1,  # one=1\n    # two\n    'b'  # why\n    : 2,\n}\n",
    );
  });

  it.each([
    "x = dict(|a)\n",
    "x = dict(|a, b=1)\n",
    "x = dict(|**a)\n",
    "x = dict(|a=1, **b)\n",
    "x = dict(|a=1 for b in c)\n",
    "x = dict(|a=)\n",
    "x = dict(a=1|\n",
    "x = o.dict(|a=1)\n",
    "x = dict(a=f(|1))\n",
    "x = (dict  # why\n     (|a=1))\n",
    "x = f'{dict(|a=1)}'\n",
    "match x:\n    case dict(|a=1):\n        pass\n",
  ])("isn't offered for %j", (code) => {
    expect(labels(code)).toEqual([]);
  });
});

describe("Python Convert dict", () => {
  it("offers the innermost call and the innermost literal", () => {
    expect(labels("x = {'a': dict(|b=1)}\n")).toEqual([CONSTRUCTOR, LITERAL]);
    expect(convert("x = {'a': {|'b': 1}}\n")).toBe("x = {'a': dict(b=1)}\n");
  });

  it.each([
    "def dict(**k): pass",
    "class dict: pass",
    "type dict = int",
    "dict = f",
    "a = dict = f",
    "a, (dict, *b) = f",
    "dict: type = f",
    "dict += f",
    "(dict := f)",
    "import dict",
    "import dict.a",
    "from m import a, dict",
    "from m import a as dict",
    "for dict in m: pass",
    "with m as dict: pass",
    "with m as (a, dict): pass",
    "try: pass\nexcept E as dict: pass",
    "match m:\n    case dict: pass",
    "match m:\n    case [a, *dict]: pass",
    "match m:\n    case {'a': 1, **dict}: pass",
    "match m:\n    case a as dict: pass",
    "def f(dict): pass",
    "def f(*dict): pass",
    "def f(dict: type = int): pass",
    "lambda dict: 1",
    "def f[dict](): pass",
  ])("isn't offered after %j", (own) => {
    expect(labels(`${own}\nx = {|'a': 1}\n`)).toEqual([]);
    expect(labels(`${own}\nx = dict(|a=1)\n`)).toEqual([]);
  });

  it.each([
    "def f(a=dict, *, b: type = dict) -> dict: pass",
    "lambda a=dict: a",
    "a = dict",
    "a: dict = dict(b)",
    "a = b[dict]",
    "f(dict=1, a=dict)",
    "a.dict = dict",
    "import a.dict",
    "from a.dict import b",
    "from dict import b",
    "from a import dict as b",
    "for a in dict: pass",
    "[dict for a in (b, dict)]",
    "match m:\n    case dict(): pass",
    "match m:\n    case a(dict=1): pass",
  ])("is offered after %j", (use) => {
    expect(labels(`${use}\nx = {|'a': 1}\n`)).toEqual([LITERAL]);
    expect(labels(`${use}\nx = dict(|a=1)\n`)).toEqual([CONSTRUCTOR]);
  });

  it("tells a method named dict from the built-in", () => {
    const model = "class A:\n    def dict(self):\n        return {'a': 1}\n";
    expect(convert(model.replace("{", "{|"))).toBe(model.replace("{'a': 1}", "dict(a=1)"));
    expect(labels(`${model}b = {|'a': 1}\n`)).toEqual([LITERAL]);
    // Evaluated in the class body, where `dict` is the method.
    expect(labels(`${model}    b = {|'a': 1}\n`)).toEqual([]);
    expect(labels(`${model}    def f(self, b={|'a': 1}): pass\n`)).toEqual([]);
    expect(labels(`${model}    f = lambda b={|'a': 1}: b\n`)).toEqual([]);
    expect(labels(`${model}    f = lambda: {|'a': 1}\n`)).toEqual([LITERAL]);
  });

  it("isn't offered for a name that Python mangles in a class", () => {
    expect(labels("class A:\n    def f(self):\n        return {|'__a': 1}\n")).toEqual([]);
    expect(labels("class A:\n    def f(self):\n        return dict(|__a=1)\n")).toEqual([]);
    expect(labels("class A:\n    def f(self):\n        return {|'__a__': 1}\n")).toEqual([LITERAL]);
    expect(labels("x = {|'__a': 1}\n")).toEqual([LITERAL]);
  });

  it("is one undo step and leaves a changed document alone", () => {
    const view = mount("x = {|'a': 1}\n");
    const [action] = offered(view);
    void action!.run();
    undo(view);
    expect(view.state.doc.toString()).toBe("x = {'a': 1}\n");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "y = 1\n" } });
    void action!.run();
    expect(view.state.doc.toString()).toBe("y = 1\n");
  });

  it("walks the whole syntax tree once per tree", () => {
    const view = mount("x = {|'a': 1}\n");
    const tree = syntaxTree(view.state);
    const spy = vi.spyOn(Object.getPrototypeOf(tree), "iterate");
    expect(pythonDictFormIntentions(view)).toHaveLength(1);
    expect(pythonDictFormIntentions(view)).toHaveLength(1);
    const wholeTreeWalks = spy.mock.calls.filter((args) => {
      const spec = args[0] as { from?: number; to?: number } | undefined;
      return spec?.from === undefined && spec?.to === undefined;
    });
    expect(wholeTreeWalks).toHaveLength(1);
  });

  it("rechecks a redefinition after an edit", () => {
    const view = mount("x = {|'a': 1}\n");
    expect(offered(view)).toHaveLength(1);
    view.dispatch({ changes: { from: 0, insert: "dict = 1\n" } });
    expect(offered(view)).toEqual([]);
    undo(view);
    expect(offered(view)).toHaveLength(1);
  });

  it("isn't offered in a read-only file or with a selection", () => {
    expect(offered(mount("x = {|'a': 1}\n", { ...ctx, readOnly: true }))).toEqual([]);
    const view = mount("x = {|'a': 1}\n");
    view.dispatch({ selection: { anchor: 5, head: 8 } });
    expect(offered(view)).toEqual([]);
  });
});

import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { lspDoc } from "@/editor/lsp/lsp";
import {
  PYTHON_SET_FUNCTION_TO_LITERAL_INSPECTION as ID,
  PYTHON_SET_FUNCTION_TO_LITERAL_PRODUCER,
} from "@/platform/inspections";
import { commands, type PythonFacts } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { pythonSetFunctionToLiteralExtension, setFunctionToLiteralFindings } from "./pythonSetFunctionToLiteral";

vi.mock("@/platform/ipc", async (orig) => ({
  ...(await orig<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;

const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [python] }));
const check = (source: string) =>
  setFunctionToLiteralFindings(stateOf(source)).map(({ from, to }) => source.slice(from, to));
const replacementOf = (source: string) => setFunctionToLiteralFindings(stateOf(source))[0]?.replacement ?? null;
function fixed(source: string): string {
  const finding = setFunctionToLiteralFindings(stateOf(source))[0];
  if (!finding || finding.replacement === null) throw new Error("expected a quick fix");
  return source.slice(0, finding.from) + finding.replacement + source.slice(finding.to);
}

describe("setFunctionToLiteralFindings", () => {
  it.each([
    ["a list literal", "set([1, 2])", ["set([1, 2])"]],
    ["a single-element list", "set([x])", ["set([x])"]],
    ["a list with a trailing comma", "set([x,])", ["set([x,])"]],
    ["a tuple literal", "set((1, 2))", ["set((1, 2))"]],
    ["a single-element tuple", "set((1,))", ["set((1,))"]],
    ["a parenthesized tuple", "set(((1, 2)))", ["set(((1, 2)))"]],
    ["a deeply parenthesized tuple", "set((((1, 2))))", ["set((((1, 2))))"]],
    ["a set literal", "set({1, 2})", ["set({1, 2})"]],
    ["a starred list", "set([*xs])", ["set([*xs])"]],
    ["a starred set", "set({*xs})", ["set({*xs})"]],
    ["a trailing comma after the argument", "set([1, 2],)", ["set([1, 2],)"]],
    ["a tuple argument with a trailing comma", "set((1, 2),)", ["set((1, 2),)"]],
    ["whitespace around the argument", "set(  [1, 2]  )", ["set(  [1, 2]  )"]],
  ])("reports %s", (_name, source, expected) => {
    expect(check(source)).toEqual(expected);
  });

  it("reports the whole call range with its replacement", () => {
    const source = "x = set([1, 2])\n";
    const from = source.indexOf("set(");
    expect(setFunctionToLiteralFindings(stateOf(source))).toEqual([{ from, to: from + 11, replacement: "{1, 2}" }]);
  });

  it("keeps an f-string replacement field when the literal opens it", () => {
    expect(fixed('f"{set([1, 2])}"')).toBe('f"{ {1, 2}}"');
    expect(fixed('f"{len(set([1, 2]))}"')).toBe('f"{len({1, 2})}"');
  });

  it("reports calls in functions, classes and expressions in source order", () => {
    expect(check("def f():\n    return set([1])\nclass C:\n    x = set((2, 3))\n")).toEqual([
      "set([1])",
      "set((2, 3))",
    ]);
    expect(check("value = [set({1}), set([*xs])]")).toEqual(["set({1})", "set([*xs])"]);
  });

  it.each([
    ["a call without arguments", "set()"],
    ["an empty list", "set([])"],
    ["an empty tuple", "set(())"],
    ["an empty dict", "set({})"],
    ["a string literal", 'set("ab")'],
    ["a bytes literal", 'set(b"ab")'],
    ["a dict literal", "set({1: 2})"],
    ["a list comprehension", "set([x for x in y])"],
    ["a set comprehension", "set({x for x in y})"],
    ["a dict comprehension", "set({x: y for x, y in pairs})"],
    ["a generator expression", "set(x for x in y)"],
    ["a parenthesized generator expression", "set((x for x in y))"],
    ["a parenthesized name", "set((x))"],
    ["a name", "set(x)"],
    ["multiple arguments", "set([1], [2])"],
    ["a keyword argument", "set(a=1)"],
    ["a keyword argument after a literal", "set([1], a=2)"],
    ["a star argument", "set(*xs)"],
    ["a double-star argument", "set(**d)"],
    ["an attribute call", "builtins.set([1, 2])"],
    ["a method call", "obj.set([1, 2])"],
    ["a conditional expression", "set([1] if c else [2])"],
  ])("leaves %s alone", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("skips calls with comments inside them but keeps a comment after the call", () => {
    expect(check("set([1,  # c\n    2])")).toEqual([]);
    expect(check("set(  # c\n    [1, 2])")).toEqual([]);
    expect(check("set([1, 2]  # c\n)")).toEqual([]);
    expect(check("set([1, 2])  # c")).toEqual(["set([1, 2])"]);
  });

  it("skips incomplete calls and literal syntax errors", () => {
    expect(check("set([1, 2]")).toEqual([]);
    expect(check("set([1, 2")).toEqual([]);
    expect(check("set(")).toEqual([]);
    expect(check("set((1, 2)")).toEqual([]);
  });

  it.each([
    ["an assignment", "set = list\nset([1, 2])"],
    ["a function", "def set():\n    pass\nset([1, 2])"],
    ["a class", "class set:\n    pass\nset([1, 2])"],
    ["a parameter", "def f(set):\n    return set([1, 2])"],
    ["a local assignment", "def f():\n    set = 1\n    return set([1, 2])"],
    ["an import", "import set\nset([1, 2])"],
    ["a dotted import", "import set.sub\nset([1, 2])"],
    ["an import alias", "import mod as set\nset([1, 2])"],
    ["a from-import", "from mod import set\nset([1, 2])"],
    ["a parenthesized from-import", "from mod import (set, other)\nset([1, 2])"],
    ["a match capture", "match value:\n    case set:\n        pass\nset([1, 2])"],
    ["a type alias", "type set = int\nset([1, 2])"],
    ["a later assignment", "set([1, 2])\nset = 1"],
  ])("ignores a call to set shadowed by %s", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("reports calls when another name is shadowed or the import is aliased away", () => {
    expect(check("list = []\nset([1, 2])")).toEqual(["set([1, 2])"]);
    expect(check("from mod import set as other\nset([1, 2])")).toEqual(["set([1, 2])"]);
  });

  it.each([
    ["a list", "set([a, b])", "{a, b}"],
    ["a single-element list", "set([a])", "{a}"],
    ["a tuple", "set((a, b))", "{a, b}"],
    ["a single-element tuple", "set((a,))", "{a}"],
    ["a single-element tuple with space", "set((a, ))", "{a}"],
    ["a parenthesized tuple", "set(((1, 2)))", "{1, 2}"],
    ["a set literal", "set({a, b})", "{a, b}"],
    ["a starred list", "set([*xs])", "{*xs}"],
    ["a starred set", "set({*xs})", "{*xs}"],
    ["a starred tuple", "set((*xs,))", "{*xs}"],
    ["a trailing comma after the argument", "set([a, b],)", "{a, b}"],
    ["a trailing comma in the list", "set([a,])", "{a,}"],
    ["the inner spacing", "set(  [ 1, 2 ]  )", "{ 1, 2 }"],
    ["the elements' source text", 'set([f(1, 2), "a, b"])', '{f(1, 2), "a, b"}'],
  ])("rewrites %s to a set literal", (_name, source, expected) => {
    expect(fixed(source)).toBe(expected);
  });

  it("reports calls spanning lines without offering a replacement", () => {
    const source = "set(\n    [1, 2]\n)";
    expect(setFunctionToLiteralFindings(stateOf(source))).toEqual([{ from: 0, to: source.length, replacement: null }]);
    expect(check(source)).toEqual([source]);
    expect(check("set([1,\n    2])")).toEqual(["set([1,\n    2])"]);
    expect(replacementOf("set([\n    1,\n    2,\n])")).toBeNull();
  });
});

const PATH = "/p/a.py";
const ctx: EditorDocContext = {
  doc: 7,
  path: PATH,
  language: "python",
  uiMode: "Python",
  readOnly: false,
  virtual: false,
};
const FACTS: PythonFacts = { classes: [], suppressions: [], shadowings: [] };
const ok = (data: PythonFacts = FACTS) => ({ status: "ok" as const, data });
const docPythonFacts = vi.spyOn(commands, "docPythonFacts");
const views: EditorView[] = [];

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const reported = (count = 1) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout: 3000 });
const profile = (overrides: Record<string, unknown>) =>
  useProject.setState({
    project: null,
    settings: {
      inspections: { profile: "default", default: overrides, project: {}, ideProfiles: {}, projectProfiles: {} },
    } as never,
  });

function mount(doc: string, extra: Extension[] = [], context: EditorDocContext = ctx) {
  const state = completedSyntaxState(
    EditorState.create({
      doc,
      extensions: [python, lspDoc.of(context), pythonSetFunctionToLiteralExtension(context), ...extra],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

beforeEach(() => {
  docPythonFacts.mockReset().mockResolvedValue(ok());
  useProject.setState({ project: null, settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  setFileDiagnostics(PATH, PYTHON_SET_FUNCTION_TO_LITERAL_PRODUCER, []);
  useProject.setState({ project: null, settings: null });
});

describe("the set function to literal inspection in the editor", () => {
  it("publishes findings with the message, range, severity and code", async () => {
    mount("x = set([1, 2])\n");
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(ctx.doc);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 4 }, end: { line: 0, col: 15 } },
        severity: "info",
        message: "Function call can be replaced with set literal",
        source: "Python",
        code: ID,
      },
    ]);
  });

  it("rewrites the call from the quick fix and intention", async () => {
    const view = mount("set([1, 2])\n");
    await reported();
    view.dispatch({ selection: { anchor: 1 } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Replace function call with set literal"]);
    const fixes = contributedQuickFixes(view, 0, 11);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: "python.setFunctionToLiteral:0:11",
      label: "Replace function call with set literal",
      quickFix: true,
    });
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("{1, 2}\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 3000 });
  });

  it("reports a multi-line call without offering a quick fix", async () => {
    const view = mount("set(\n    [1, 2]\n)\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        range: { start: { line: 0, col: 0 }, end: { line: 2, col: 1 } },
        severity: "info",
        message: "Function call can be replaced with set literal",
        code: ID,
      },
    ]);
    view.dispatch({ selection: { anchor: 0 } });
    expect(contributedQuickFixes(view, 0, 4)).toEqual([]);
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    profile({ [ID]: { enabled: false } });
    const view = mount("set([1, 2])\n");
    await wait(500);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    useProject.setState({ settings: null });
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(ctx.doc);
    expect(contributedQuickFixes(view, 0, 11)).toHaveLength(1);
    profile({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 3000 });
    profile({ [ID]: { enabled: false } });
    await wait(20);
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 0, 11)).toEqual([]);
  });

  it("drops findings covered by a PySetFunctionToLiteral noinspection comment", async () => {
    docPythonFacts.mockResolvedValue(
      ok({
        classes: [],
        shadowings: [],
        suppressions: [
          {
            ids: ["PySetFunctionToLiteral"],
            range: { start: { line: 0, col: 0 }, end: { line: 0, col: 10 } },
          },
        ],
      }),
    );
    mount("set([1])\nset((2, 3))\n");
    await reported();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 1, col: 0 }, end: { line: 1, col: 11 } },
        severity: "info",
        message: "Function call can be replaced with set literal",
        source: "Python",
        code: ID,
      },
    ]);
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount("set([1, 2])\n");
    await reported();
    const [stale] = contributedQuickFixes(view, 0, 11);
    expect(stale).toMatchObject({ label: "Replace function call with set literal", quickFix: true });
    view.dispatch({ changes: { from: 9, to: 9, insert: ", 3" } });
    expect(contributedQuickFixes(view, 0, 11)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe("set([1, 2, 3])\n");
    await vi.waitFor(
      () =>
        expect(contributedQuickFixes(view, 0, 14).map((f) => f.label)).toEqual([
          "Replace function call with set literal",
        ]),
      { timeout: 3000 },
    );
    const [fresh] = contributedQuickFixes(view, 0, 14);
    await fresh!.run();
    expect(view.state.doc.toString()).toBe("{1, 2, 3}\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 3000 });
  });

  it("does not offer fixes in a read-only editor", async () => {
    const view = mount("set([1, 2])\n", [EditorState.readOnly.of(true)]);
    await reported();
    expect(contributedQuickFixes(view, 0, 11)).toEqual([]);
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("only applies to editable, non-virtual Python documents", () => {
    expect(pythonSetFunctionToLiteralExtension({ ...ctx, language: "typescript" })).toEqual([]);
    expect(pythonSetFunctionToLiteralExtension({ ...ctx, virtual: true })).toEqual([]);
    expect(pythonSetFunctionToLiteralExtension({ ...ctx, readOnly: true })).toEqual([]);
    expect(pythonSetFunctionToLiteralExtension({ ...ctx, doc: -1 })).toEqual([]);
    expect(pythonSetFunctionToLiteralExtension(ctx)).not.toEqual([]);
  });
});

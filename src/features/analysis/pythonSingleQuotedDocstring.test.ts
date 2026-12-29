import { syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { lspDoc } from "@/editor/lsp/lsp";
import { PYTHON_SINGLE_QUOTED_DOCSTRING_INSPECTION } from "@/platform/inspections";
import type { commands, PythonFacts } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { indexedNodes, nodesNamed } from "./pythonNodes";
import {
  pythonSingleQuotedDocstringExtension,
  pythonSingleQuotedDocstringInspection,
  singleQuotedDocstringFindings,
  type SingleQuotedDocstringFinding,
} from "./pythonSingleQuotedDocstring";

const ipc = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  docPythonFacts: vi.fn<typeof commands.docPythonFacts>(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: ipc.isTauri,
    commands: { ...real.commands, docPythonFacts: ipc.docPythonFacts },
  };
});

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const PATH = "/p/m.py";
const EMPTY: PythonFacts = { classes: [], suppressions: [], shadowings: [] };
const ok = <T>(data: T) => ({ status: "ok" as const, data });

const views: EditorView[] = [];

const ctx = (overrides: Partial<EditorDocContext> = {}): EditorDocContext => ({
  doc: 3,
  path: PATH,
  language: "python",
  uiMode: "Python",
  readOnly: false,
  virtual: false,
  ...overrides,
});

function mount(
  doc: string,
  options: { context?: Partial<EditorDocContext>; readOnlyState?: boolean; selection?: number } = {},
): EditorView {
  const context = ctx(options.context);
  const state = completedSyntaxState(
    EditorState.create({
      doc,
      ...(options.selection === undefined ? {} : { selection: { anchor: options.selection } }),
      extensions: [
        python,
        lspDoc.of(context),
        pythonSingleQuotedDocstringExtension(context),
        ...(options.readOnlyState ? [EditorState.readOnly.of(true)] : []),
      ],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

function scan(doc: string): SingleQuotedDocstringFinding[] {
  return singleQuotedDocstringFindings(completedSyntaxState(EditorState.create({ doc, extensions: [python] })));
}

/** `scan` with the shared node index already built, as in the shared syntax-inspection pass. */
function scanIndexed(doc: string): SingleQuotedDocstringFinding[] {
  const state = completedSyntaxState(EditorState.create({ doc, extensions: [python] }));
  const tree = syntaxTree(state)!;
  nodesNamed(tree, "IfStatement");
  return singleQuotedDocstringFindings(state, tree);
}

/** The quote runs and fix of every finding of `doc`. */
const summarize = (doc: string) =>
  scan(doc).map((finding) => ({
    spans: finding.spans.map((span) => doc.slice(span.from, span.to)),
    fix: finding.fix,
  }));

beforeEach(() => {
  ipc.isTauri.mockReturnValue(true);
  ipc.docPythonFacts.mockReset().mockResolvedValue(ok(EMPTY));
  useProject.setState({ settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ settings: null });
});

describe("singleQuotedDocstringFindings", () => {
  it("reports module, class and function docstrings with their quote runs and fixes", () => {
    const src = "'module'\nclass C:\n    \"class\"\ndef f():\n    '''func'''\n";
    const classAt = src.indexOf('"class"');
    const funcAt = src.indexOf("'''func'''");
    const found = scan(src);
    expect(found.map((f) => [f.literalFrom, f.literalTo])).toEqual([
      [0, 8],
      [classAt, classAt + 7],
      [funcAt, funcAt + 10],
    ]);
    expect(found.map((f) => f.spans.map((s) => src.slice(s.from, s.to)))).toEqual([
      ["'", "'"],
      ['"', '"'],
      ["'''", "'''"],
    ]);
    expect(found.map((f) => f.fix)).toEqual(['"""module"""', '"""class"""', '"""func"""']);
    // The closing span ends at the literal's end.
    expect(found[0]!.spans[1]).toEqual({ from: 7, to: 8 });
  });

  it("reports docstrings of async and nested functions in source order", () => {
    const src = "async def a():\n    'a'\n\ndef outer():\n    def inner():\n        'i'\n";
    const found = scan(src);
    expect(found.map((f) => [f.literalFrom, f.fix])).toEqual([
      [src.indexOf("'a'"), '"""a"""'],
      [src.indexOf("'i'"), '"""i"""'],
    ]);
    expect(found[0]!.spans.map((s) => src.slice(s.from, s.to))).toEqual(["'", "'"]);
  });

  it("keeps prefixes and excludes them from the spans", () => {
    const src = "def a():\n    r'x'\n\ndef b():\n    u\"y\"\n\ndef c():\n    R'z'\n\ndef d():\n    u'''w'''\n";
    expect(summarize(src)).toEqual([
      { spans: ["'", "'"], fix: 'r"""x"""' },
      { spans: ['"', '"'], fix: 'u"""y"""' },
      { spans: ["'", "'"], fix: 'R"""z"""' },
      { spans: ["'''", "'''"], fix: 'u"""w"""' },
    ]);
    const first = scan(src)[0]!;
    expect(first.literalFrom).toBe(src.indexOf("r'x'"));
    expect(first.spans[0]!.from).toBe(src.indexOf("r'x'") + 1);
  });

  it.each(['"""x"""\n', 'r"""x"""\n', 'u"""x"""\n', 'R"""x"""\n'])(
    "does not report the triple double-quoted docstring %j",
    (src) => expect(scan(src)).toEqual([]),
  );

  it.each([
    "def f():\n    b'x'\n",
    "def f():\n    rb'x'\n",
    "def f():\n    f'x'\n",
    "def f():\n    t'x'\n",
    "x = 'a'\n",
    "def f():\n    x = 1\n    'not a docstring'\n",
    "print('a')\n",
  ])("does not report the non-docstring string %j", (src) => expect(scan(src)).toEqual([]));

  it.each([
    "def f():\n    ''\n",
    'def f():\n    ""\n',
    "def f():\n    ''''''\n",
    "def f():\n    r''\n",
    'def f():\n    u""\n',
    'def f():\n    """"""\n',
    "def f():\n    '' ''\n",
  ])("skips the empty docstring %j", (src) => expect(scan(src)).toEqual([]));

  it.each([
    "def f():\n    '''a''\n",
    "def f():\n    '''''\n",
    "def f():\n    'a\n",
    "def f():\n    'a' 'b\n",
    "def f():\n    '''a\n    x = 1\n",
  ])("skips the broken literal %j", (src) => expect(scan(src)).toEqual([]));

  it("reports a parenthesized docstring", () => {
    const src = "def f():\n    ('x')\n";
    expect(summarize(src)).toEqual([{ spans: ["'", "'"], fix: '"""x"""' }]);
    expect(scan(src)[0]!.literalFrom).toBe(src.indexOf("'x'"));
  });

  it("reports a parenthesized implicit concatenation as one docstring", () => {
    const doc = "def f():\n    ('a' 'b')\n";
    const found = scanIndexed(doc);
    expect(found).toHaveLength(1);
    expect(found[0]!.fix).toBe('"""ab"""');
    expect(found[0]!.spans.map((span) => doc.slice(span.from, span.to))).toEqual(["'", "'"]);
  });

  it("joins an implicit concatenation of matching parts", () => {
    expect(summarize("def f():\n    'a' 'b'\n")).toEqual([{ spans: ["'", "'"], fix: '"""ab"""' }]);
    expect(summarize("def f():\n    '''a''' '''b'''\n")).toEqual([{ spans: ["'''", "'''"], fix: '"""ab"""' }]);
    const found = scan("def f():\n    'a' 'b'\n")[0]!;
    expect([found.literalFrom, found.literalTo]).toEqual([13, 20]);
    expect(found.spans).toEqual([
      { from: 13, to: 14 },
      { from: 19, to: 20 },
    ]);
  });

  it.each([
    'def f():\n    """a""" """b"""\n',
    "def f():\n    'a' \"b\"\n",
    "def f():\n    'a' r'b'\n",
    "def f():\n    ('a'  # note\n     'b')\n",
  ])("skips the implicit concatenation %j", (src) => expect(scan(src)).toEqual([]));

  it("escapes a trailing double quote and triple double quotes in the body", () => {
    expect(scan("def f():\n    'a\"'\n")[0]!.fix).toBe('"""a\\""""');
    expect(scan('def f():\n    "a\\""\n')[0]!.fix).toBe('"""a\\""""');
    expect(scan("def f():\n    '''a\"\"\"b'''\n")[0]!.fix).toBe('"""a\\"\\"\\"b"""');
  });

  it("leaves single quotes in the body alone", () => {
    expect(scan("def f():\n    '''it's'''\n")[0]!.fix).toBe(`"""it's"""`);
  });

  it("withholds the fix when a raw string cannot be escaped safely", () => {
    expect(summarize("def f():\n    r'a\"b'\n")).toEqual([{ spans: ["'", "'"], fix: 'r"""a"b"""' }]);
    expect(summarize("def f():\n    r'a\"'\n")).toEqual([{ spans: ["'", "'"], fix: null }]);
    expect(summarize("def f():\n    r'''a\"\"\"b'''\n")).toEqual([{ spans: ["'''", "'''"], fix: null }]);
  });

  it("keeps even trailing backslashes and multi-line bodies", () => {
    expect(scan("def f():\n    'a\\\\'\n")[0]!.fix).toBe('"""a\\\\"""');
    expect(summarize("def f():\n    '''line one\n    line two'''\n")).toEqual([
      { spans: ["'''", "'''"], fix: '"""line one\n    line two"""' },
    ]);
  });

  it("skips documents longer than 200 000 characters while scanning at the limit", () => {
    const doc = "def f():\n    'doc'\n";
    const atLimit = doc + " ".repeat(200_000 - doc.length);
    expect(atLimit).toHaveLength(200_000);
    expect(scan(atLimit)).toHaveLength(1);
    expect(scan(`${atLimit} `)).toEqual([]);
    expect(pythonSingleQuotedDocstringInspection.maxLength).toBe(200_000);
  });

  it("reuses the shared node index without walking the tree again", () => {
    const state = completedSyntaxState(EditorState.create({ doc: "def f():\n    'x'\n", extensions: [python] }));
    const tree = syntaxTree(state)!;
    const spy = vi.spyOn(tree, "iterate");
    nodesNamed(tree, "IfStatement");
    expect(singleQuotedDocstringFindings(state, tree)).toHaveLength(1);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("does not build the shared node index when called on its own", () => {
    const state = completedSyntaxState(EditorState.create({ doc: "def f():\n    'x'\n", extensions: [python] }));
    const tree = syntaxTree(state)!;
    const spy = vi.spyOn(tree, "iterate");
    expect(singleQuotedDocstringFindings(state, tree)).toHaveLength(1);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(indexedNodes(tree, "String")).toBeUndefined();
    spy.mockRestore();
  });

  it("reports a continued docstring once through the shared node index", () => {
    const found = scanIndexed("def f():\n    'a' 'b'\n");
    expect(found).toHaveLength(1);
    expect(found[0]!.fix).toBe('"""ab"""');
  });
});

describe("the inspection in the editor", () => {
  const reported = (count: number, timeout = 2000) =>
    vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout });

  it("reports both quote runs of every docstring with the inspection's message and severity", async () => {
    const doc = `'module'
class C:
    "class"
def f():
    '''func'''
`;
    mount(doc);
    await reported(6);
    expect(ipc.docPythonFacts).toHaveBeenCalledWith(3);
    const found = diagnosticsFor(PATH);
    expect(found[0]).toMatchObject({
      severity: "info",
      source: "Python",
      message: "Triple double-quoted strings should be used for docstrings.",
      code: PYTHON_SINGLE_QUOTED_DOCSTRING_INSPECTION,
    });
    expect(found.map((d) => [d.range.start.line, d.range.start.col, d.range.end.col])).toEqual([
      [0, 0, 1],
      [0, 7, 8],
      [2, 4, 5],
      [2, 10, 11],
      [4, 4, 7],
      [4, 11, 14],
    ]);
  });

  it("applies a profile severity override and turns off with the profile", async () => {
    const doc = "def f():\n    'doc'\n";
    const open = doc.indexOf("'doc'");
    const settings = (override: Record<string, unknown>) => ({
      inspections: { profile: "default", default: override, project: {}, ideProfiles: {}, projectProfiles: {} },
    });
    useProject.setState({
      settings: settings({ [PYTHON_SINGLE_QUOTED_DOCSTRING_INSPECTION]: { severity: "error" } }) as never,
    });
    const view = mount(doc);
    await reported(2);
    expect(diagnosticsFor(PATH).map((d) => d.severity)).toEqual(["error", "error"]);

    useProject.setState({
      settings: settings({ [PYTHON_SINGLE_QUOTED_DOCSTRING_INSPECTION]: { enabled: false } }) as never,
    });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
    expect(contributedQuickFixes(view, open, open + 1)).toEqual([]);

    useProject.setState({ settings: null });
    await reported(2);
  });

  it("offers the quick fix on the opening and closing quotes and applies it", async () => {
    const doc = "def f():\n    'doc'\n";
    const open = doc.indexOf("'doc'");
    const close = open + 4;
    const view = mount(doc);
    await reported(2);
    const atOpen = contributedQuickFixes(view, open, open + 1);
    expect(atOpen).toHaveLength(1);
    expect(atOpen[0]).toMatchObject({
      label: "Convert docstring to the triple double-quoted string form",
      quickFix: true,
    });
    const atClose = contributedQuickFixes(view, close, close + 1);
    expect(atClose.map((fix) => fix.label)).toEqual(["Convert docstring to the triple double-quoted string form"]);

    const body = open + 2;
    expect(contributedQuickFixes(view, body, body)).toEqual([]);
    view.dispatch({ selection: { anchor: open } });
    expect(contributedIntentions(view).map((intention) => intention.label)).toEqual([
      "Convert docstring to the triple double-quoted string form",
    ]);
    view.dispatch({ selection: { anchor: close } });
    expect(contributedIntentions(view).map((intention) => intention.label)).toEqual([
      "Convert docstring to the triple double-quoted string form",
    ]);
    view.dispatch({ selection: { anchor: body } });
    expect(contributedIntentions(view)).toEqual([]);

    atClose[0]!.run();
    expect(view.state.doc.toString()).toBe('def f():\n    """doc"""\n');
    expect(contributedQuickFixes(view, open, open + 1)).toEqual([]);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("reports a raw docstring without offering a fix that would change its value", async () => {
    const doc = `def f():\n    r'a"'\n`;
    const at = doc.indexOf("r'") + 1;
    const openCol = doc.split("\n")[1]!.indexOf("r'") + 1;
    const view = mount(doc, { selection: at });
    await reported(2);
    expect(diagnosticsFor(PATH).map((d) => [d.range.start.line, d.range.start.col])).toEqual([
      [1, openCol],
      [1, openCol + 3],
    ]);
    expect(contributedQuickFixes(view, at, at + 1)).toEqual([]);
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("drops the docstrings that a matching noinspection comment covers", async () => {
    const doc = "'module'\ndef f():\n    'doc'\n";
    ipc.docPythonFacts.mockResolvedValue(
      ok({
        classes: [],
        shadowings: [],
        suppressions: [
          { ids: ["PySingleQuotedDocstring"], range: { start: { line: 0, col: 0 }, end: { line: 1, col: 0 } } },
        ],
      }),
    );
    const view = mount(doc);
    await reported(2);
    expect(diagnosticsFor(PATH).map((d) => d.range.start.line)).toEqual([2, 2]);
    const moduleAt = doc.indexOf("'module'");
    expect(contributedQuickFixes(view, moduleAt, moduleAt + 1)).toEqual([]);
    const fnAt = doc.indexOf("'doc'");
    expect(contributedQuickFixes(view, fnAt, fnAt + 1)).toHaveLength(1);
  });

  it("ignores results of a run whose document changed while its facts were pending", async () => {
    let resolveFirst!: (value: { status: "ok"; data: PythonFacts }) => void;
    const first = new Promise<{ status: "ok"; data: PythonFacts }>((resolve) => {
      resolveFirst = resolve;
    });
    ipc.docPythonFacts.mockImplementationOnce(() => first);
    const view = mount("def f():\n    'first'\n");
    await vi.waitFor(() => expect(ipc.docPythonFacts).toHaveBeenCalledTimes(1));
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "def f():\n    'second'\n" } });
    resolveFirst({ status: "ok", data: EMPTY });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(diagnosticsFor(PATH)).toEqual([]);
    await reported(2);
    expect(ipc.docPythonFacts).toHaveBeenCalledTimes(2);
  });

  it("offers no fix in a read-only view", async () => {
    const doc = "def f():\n    'doc'\n";
    const at = doc.indexOf("'doc'");
    const view = mount(doc, { readOnlyState: true, selection: at });
    await reported(2);
    expect(contributedQuickFixes(view, at, at + 1)).toEqual([]);
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("publishes nothing for a file without single quoted docstrings", async () => {
    mount('x = \'a\'\n"""doc"""\n');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ipc.docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("clears published diagnostics when the document grows past the size limit", async () => {
    const view = mount("def f():\n    'doc'\n");
    await reported(2);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " ".repeat(200_000) } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 3000 });
  });

  it("applies only to writable Python documents", () => {
    expect(pythonSingleQuotedDocstringExtension(ctx({ language: "typescript" }))).toEqual([]);
    expect(pythonSingleQuotedDocstringExtension(ctx({ virtual: true }))).toEqual([]);
    expect(pythonSingleQuotedDocstringExtension(ctx({ readOnly: true }))).toEqual([]);
    expect(pythonSingleQuotedDocstringExtension(ctx({ doc: -1 }))).toEqual([]);
    expect(pythonSingleQuotedDocstringExtension(ctx())).not.toEqual([]);
  });

  it("publishes nothing outside Tauri", async () => {
    ipc.isTauri.mockReturnValue(false);
    mount("def f():\n    'doc'\n");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ipc.docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });
});

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { lspDoc } from "@/editor/lsp/lsp";
import { DEFAULT_INSPECTIONS, PYTHON_MISSING_DOCSTRING_INSPECTION } from "@/platform/inspections";
import type { commands, PythonFacts, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { missingDocstringFindings, pythonMissingDocstringExtension } from "./pythonMissingDocstring";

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
const PATH = "/p/b.py";
const EMPTY: PythonFacts = { classes: [], suppressions: [], shadowings: [] };
const ok = <T>(data: T) => ({ status: "ok" as const, data });
const DOC = '"""Module."""\n';

const ctx: EditorDocContext = {
  doc: 3,
  path: PATH,
  language: "python",
  uiMode: "Python",
  readOnly: false,
  virtual: false,
};

/** `kind owner text` of every finding. */
function scan(doc: string): string[] {
  const state = completedSyntaxState(EditorState.create({ doc, extensions: [python] }));
  return missingDocstringFindings(state).map((f) => `${f.kind} ${f.owner} ${state.sliceDoc(f.from, f.to)}`);
}

describe("missingDocstringFindings", () => {
  it.each<[string, string, string[]]>([
    ["a module", "# comment\nimport os\n", ["missing module import"]],
    ["a module that starts with a decorator", "@a\ndef _f(): pass\n", ["missing module @"]],
    ["a function", `${DOC}def f(a):\n    return a\n`, ["missing function f"]],
    ["a one-line function", `${DOC}def f(): pass\n`, ["missing function f"]],
    ["an async and a decorated function", `${DOC}@a\nasync def f():\n    pass\n`, ["missing function f"]],
    ["a nested function", `${DOC}def _f():\n    def g():\n        pass\n`, ["missing function g"]],
    ["a class and its methods", `${DOC}class A:\n    def f(self): ...\n`, ["missing class A", "missing function f"]],
    ["a method under a condition", `${DOC}class _A:\n    if x:\n        def f(self): ...\n`, ["missing function f"]],
    ["a string after another statement", `${DOC}def f():\n    x = 1\n    "text"\n`, ["missing function f"]],
    [
      "bytes and an f-string",
      `${DOC}def f():\n    b"a"\ndef g():\n    f"a"\n`,
      ["missing function f", "missing function g"],
    ],
    ["a pytest fixture", `${DOC}@pytest.fixture()\ndef test_db(): ...\n`, ["missing function test_db"]],
    ["a class only named like a test", `${DOC}class TestData:\n    x = 1\n`, ["missing class TestData"]],
    ["a property getter", `${DOC}class _A:\n    @property\n    def x(self): ...\n`, ["missing function x"]],
    [
      "empty docstrings",
      `""\ndef f():\n    """\n    """\nclass A:\n    r''\n`,
      ['empty module ""', 'empty function """\n    """', "empty class r''"],
    ],
    ["an empty concatenated docstring", `${DOC}def f():\n    ("" " ")\n`, ['empty function ("" " ")']],
  ])("reports %s", (_name, doc, expected) => {
    expect(scan(doc)).toEqual(expected);
  });

  it.each([
    ["an empty file", ""],
    ["a file with only comments", "# a\n\n# b\n"],
    ["documented code", `${DOC}class A:\n    'A.'\n    def f(self):\n        # note\n        r"""F."""\n`],
    ["a docstring that shares its line", `"M."; x = 1\ndef f(): "F."; return 1\n`],
    ["a concatenated docstring with text", `${DOC}def f():\n    "" "a"\n`],
    ["a docstring in parentheses with a comment", `${DOC}def f():\n    (\n        "F."  # note\n    )\n`],
    ["private names", `${DOC}def _f(): ...\nclass _A:\n    def __init__(self): ...\n`],
    ["test functions", `${DOC}def test_a(): ...\n@pytest.mark.slow\ndef test_b(): ...\n`],
    ["test classes", `${DOC}class TestA:\n    def test_a(self): ...\nclass B(unittest.TestCase): x = 1\n`],
    ["a class with test classes inside", `${DOC}class TestA:\n    class TestB:\n        def test_a(self): ...\n`],
    [
      "setters and deleters",
      `${DOC}class _A:\n    @x.setter\n    def x(self, v): ...\n    @x.deleter\n    def x(self): ...\n`,
    ],
    ["overloads", `${DOC}@overload\ndef f(a: int): ...\n@typing.overload\ndef f(a: str): ...\n`],
    ["a function without a body", `${DOC}def f():\n`],
  ])("leaves %s alone", (_name, doc) => {
    expect(scan(doc)).toEqual([]);
  });

  it("follows base classes defined in the file", () => {
    const base = `${DOC}class A:\n    "A."\n    def f(self):\n        "F."\n    def g(self):\n        ""\n`;
    expect(
      scan(
        `${base}class B(A): ...\nclass C(B[int], metaclass=M):\n    def f(self): ...\n    def g(self): ...\n    def h(self): ...\n`,
      ),
    ).toEqual(['empty function ""', "missing function g", "missing function h"]);
  });

  it("reports nothing that a base class from another file may document", () => {
    expect(scan(`${DOC}class A(base.Model):\n    def f(self): ...\nclass B(make()):\n    def f(self): ...\n`)).toEqual(
      [],
    );
    expect(scan(`${DOC}class A(base.Model):\n    def f(self):\n        ""\n`)).toEqual(['empty function ""']);
  });

  it("knows the common standard base classes", () => {
    expect(scan(`${DOC}class A(abc.ABC, Generic[T]):\n    def f(self): ...\nclass B(Exception): ...\n`)).toEqual([
      "missing class A",
      "missing function f",
      "missing class B",
    ]);
  });

  it("does not take a class of the same name for the base class", () => {
    expect(scan(`${DOC}class A(A): ...\n`)).toEqual([]);
    expect(scan(`${DOC}class A(B): ...\nclass _B: ...\nclass B(A): ...\n`)).toEqual([]);
    expect(scan(`${DOC}class _C:\n    class A: x = 1\nclass B(A): ...\n`)).toEqual(["missing class A"]);
    expect(scan(`${DOC}class A(graphene.Enum): ...\n`)).toEqual([]);
  });

  it("finds a base class in the same scope or an enclosing one", () => {
    const nested = "    class A: ...\n    class B(A): ...\n";
    expect(scan(`${DOC}class _C:\n${nested}`)).toEqual(["missing class A", "missing class B"]);
    expect(scan(`${DOC}def _f():\n${nested}    def _g():\n        class C(A): ...\n`)).toEqual([
      "missing class A",
      "missing class B",
      "missing class C",
    ]);
  });
});

describe("pythonMissingDocstringExtension", () => {
  const views: EditorView[] = [];
  const enable = (enabled: boolean) => {
    const inspections = { ...DEFAULT_INSPECTIONS, default: { [PYTHON_MISSING_DOCSTRING_INSPECTION]: { enabled } } };
    useProject.setState({ settings: { inspections } as unknown as Settings });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    useProject.setState({ settings: null });
    ipc.docPythonFacts.mockResolvedValue(ok(EMPTY));
  });

  afterEach(() => {
    for (const view of views.splice(0)) view.destroy();
    useProject.setState({ settings: null });
    vi.useRealTimers();
  });

  async function show(doc: string, readOnly = false) {
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [
          python,
          lspDoc.of({ ...ctx, readOnly }),
          EditorState.readOnly.of(readOnly),
          pythonMissingDocstringExtension(ctx),
        ],
      }),
    });
    views.push(view);
    await vi.advanceTimersByTimeAsync(500);
    return view;
  }

  const code = `${DOC}def f(a):\n    return a\n`;
  const name = code.indexOf("f(a)");

  it("is off until the profile turns it on", async () => {
    await show(code);
    expect(diagnosticsFor(PATH)).toEqual([]);
    enable(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        message: "Missing docstring",
        severity: "info",
        range: { start: { line: 1, col: 4 }, end: { line: 1, col: 5 } },
      },
    ]);
  });

  it("inserts a stub into the reported function, wherever the caret is", async () => {
    enable(true);
    const view = await show(code);
    const fixes = contributedQuickFixes(view, name, name + 1);
    expect(fixes.map((fix) => fix.label)).toEqual(["Insert a documentation string stub"]);
    expect(fixes[0]!.quickFix).toBe(true);
    void fixes[0]!.run();
    expect(view.state.doc.toString()).toContain('def f(a):\n    """');
    expect(view.state.doc.toString()).toContain('    """\n    return a\n');
  });

  it("does not apply a stub after an edit", async () => {
    enable(true);
    const view = await show(code);
    const [fix] = contributedQuickFixes(view, name, name + 1);
    view.dispatch({ changes: { from: 0, insert: "# a\n" } });
    void fix!.run();
    expect(view.state.doc.toString()).toBe(`# a\n${code}`);
  });

  it("offers no stub for a module, a class, an empty docstring or a read-only editor", async () => {
    enable(true);
    const doc = 'class A: ...\ndef f():\n    ""\n';
    const view = await show(doc);
    expect(diagnosticsFor(PATH).map((d) => d.message)).toEqual([
      "Missing docstring",
      "Missing docstring",
      "Empty docstring",
    ]);
    expect(contributedQuickFixes(view, 0, doc.length)).toEqual([]);
    expect(contributedQuickFixes(await show(code, true), name, name + 1)).toEqual([]);
  });

  it("drops what a noinspection comment covers", async () => {
    enable(true);
    const range = { start: { line: 1, col: 0 }, end: { line: 3, col: 8 } };
    ipc.docPythonFacts.mockResolvedValue(
      ok({ ...EMPTY, suppressions: [{ ids: ["PyMissingOrEmptyDocstring"], range }] }),
    );
    await show(`${DOC}# noinspection PyMissingOrEmptyDocstring\ndef f():\n    pass\ndef g(): ...\n`);
    expect(diagnosticsFor(PATH).map((d) => d.range.start.line)).toEqual([4]);
  });
});

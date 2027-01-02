import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { TreeCursor } from "@lezer/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import {
  PYTHON_INCORRECT_DOCSTRING_INSPECTION as ID,
  PYTHON_INCORRECT_DOCSTRING_PRODUCER,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState, completedSyntaxTree } from "@/test/syntax";
import {
  incorrectDocstringFindings,
  pythonIncorrectDocstringExtension,
  type IncorrectDocstringFix,
  type IncorrectDocstringFinding,
} from "./pythonIncorrectDocstring";

const { docPythonFacts } = vi.hoisted(() => ({ docPythonFacts: vi.fn() }));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: { ...actual.commands, docPythonFacts },
  };
});
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const PATH = "/p/a.py";
const DOC = 7;

const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [python] }));

/** Findings as `missing:name` / `unexpected:name`, in order. */
function check(source: string): string[] {
  return incorrectDocstringFindings(stateOf(source)).map((finding) =>
    finding.kind === "missing" ? `missing:${finding.name}` : `unexpected:${finding.name}`,
  );
}

function findingOf(source: string, kind: IncorrectDocstringFinding["kind"], name: string): IncorrectDocstringFinding {
  const finding = incorrectDocstringFindings(stateOf(source)).find((f) => f.kind === kind && f.name === name);
  expect(finding).toBeDefined();
  return finding!;
}

function applyEdit(source: string, fix: IncorrectDocstringFix): string {
  return source.slice(0, fix.from) + fix.insert + source.slice(fix.to);
}

describe("incorrect docstring", () => {
  it.each([":param", ":parameter", ":arg", ":argument", ":key", ":keyword"])("accepts reST %s entries", (tag) => {
    const source = `def f(a):\n    """Doc.\n\n    ${tag} a: first\n    """\n`;
    expect(check(source)).toEqual([]);
  });

  it("accepts Epytext @param entries", () => {
    expect(check('def f(a):\n    """Doc.\n\n    @param a: first\n    """\n')).toEqual([]);
    expect(check('def f(a):\n    """Doc.\n\n    @type a: int\n    """\n')).toEqual([]);
  });

  it.each(["Args:", "Arguments:", "Parameters:", "args:"])("accepts Google %s sections", (header) => {
    expect(
      check(`def f(a, b):\n    """Doc.\n\n    ${header}\n        a (int): first\n        b: second\n    """\n`),
    ).toEqual([]);
  });

  it("accepts NumPy Parameters and Other Parameters sections", () => {
    const source =
      'def f(a, b):\n    """Doc.\n\n    Parameters\n    ----------\n    a : int\n\n    Other Parameters\n    ----------------\n    b : str\n    """\n';
    expect(check(source)).toEqual([]);
    expect(check('def f(a):\n    """Doc.\n\n    Parameters\n    ----------\n    a\n    """\n')).toEqual([]);
  });

  it("reports missing and unexpected parameters", () => {
    const source = 'def f(a, b):\n    """Doc.\n\n    :param a: first\n    :param z: extra\n    """\n';
    expect(check(source)).toEqual(["missing:b", "unexpected:z"]);
  });

  it("reports unexpected parameters even when all of them are unexpected", () => {
    expect(check('def f(a):\n    """Doc.\n\n    :param z: first\n    """\n')).toEqual(["missing:a", "unexpected:z"]);
    expect(check('def f():\n    """Doc.\n\n    :param z: first\n    """\n')).toEqual(["unexpected:z"]);
  });

  it.each([
    ["a plain docstring", 'def f(a):\n    """Does something with a."""\n'],
    ["an empty docstring", 'def f(a):\n    """"""\n'],
    ["a function without a docstring", "def f(a):\n    pass\n"],
    ["a :type tag only", 'def f(a):\n    """Doc.\n\n    :type a: int\n    """\n'],
    ["an empty Args section", 'def f(a):\n    """Doc.\n\n    Args:\n    """\n'],
    ["a Google Returns section", 'def f(a):\n    """Doc.\n\n    Returns:\n        a: int\n    """\n'],
    ["a NumPy Returns section", 'def f(a):\n    """Doc.\n\n    Returns\n    -------\n    a : int\n    """\n'],
    ["a Google entry without a space after the colon", 'def f(a):\n    """Doc.\n\n    Args:\n        a:int\n    """\n'],
  ])("reports nothing for %s", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("skips a first parameter named self or cls", () => {
    expect(check('def f(self, a):\n    """Doc.\n\n    :param a: x\n    """\n')).toEqual([]);
    expect(check('def f(cls, a):\n    """Doc.\n\n    :param a: x\n    """\n')).toEqual([]);
    expect(check('class C:\n    def m(self, a):\n        """Doc.\n\n        :param a: x\n        """\n')).toEqual([]);
    expect(check('def f(a, self):\n    """Doc.\n\n    :param a: x\n    """\n')).toEqual(["missing:self"]);
  });

  it("collects plain named parameters only", () => {
    expect(
      check(
        'def f(a, b=1, *args, c: int = 2, **kw):\n    """Doc.\n\n    :param a: x\n    :param b: x\n    :param c: x\n    """\n',
      ),
    ).toEqual([]);
    expect(check('def f(a, b=DEFAULT, c: list[T] = None):\n    """Doc.\n\n    :param a: x\n    """\n')).toEqual([
      "missing:b",
      "missing:c",
    ]);
    expect(check('def f(a, *args, **kw):\n    """Doc.\n\n    :param a: x\n    :param args: x\n    """\n')).toEqual([]);
  });

  it("reads the type in a reST entry", () => {
    const doc = (tag: string) => `def f(a, b):\n    """Doc.\n\n    :param a: x\n    :param ${tag} b: x\n    """\n`;
    for (const type of ["int", "list[str]", "dict of str", "a.B"]) expect(check(doc(type)), type).toEqual([]);
    expect(check(doc("int").replace(" b:", " z:"))).toEqual(["missing:b", "unexpected:z"]);
  });

  it("reports no missing parameter when an entry can't be read", () => {
    const numpy =
      'def f(a, x, y):\n    """Doc.\n\n    Parameters\n    ----------\n    a : int\n    x, y : int\n    """\n';
    expect(check(numpy)).toEqual([]);
    expect(check('def f(a, b):\n    """Doc.\n\n    Args:\n        a: x\n        b - y\n    """\n')).toEqual([]);
    expect(check('def f(a, b, *c):\n    """Doc.\n\n    Args:\n        a: x\n        *c: y\n    """\n')).toEqual([
      "missing:b",
    ]);
  });

  it("accepts keyword arguments that **kwargs takes", () => {
    const google = (sig: string) =>
      `def f(${sig}):\n    """Doc.\n\n    Args:\n        a: x\n\n    Keyword Args:\n        size: y\n    """\n`;
    expect(check(google("a, **kw"))).toEqual([]);
    expect(check(google("a, *, size"))).toEqual([]);
    expect(check(google("a"))).toEqual(["unexpected:size"]);
    expect(check('def f(a, **kw):\n    """Doc.\n\n    :param a: x\n    :key size: y\n    """\n')).toEqual([]);
  });

  it("checks methods, async, decorated and nested functions", () => {
    expect(
      check('class C:\n    @dec\n    async def m(self, x):\n        """Doc.\n\n        :param x: x\n        """\n'),
    ).toEqual([]);
    expect(
      check(
        'def outer(a):\n    """Doc.\n\n    :param a: x\n    """\n    def inner(b):\n        """Doc.\n\n        :param b: x\n        """\n',
      ),
    ).toEqual([]);
  });

  it("reads a docstring after a leading comment", () => {
    expect(check('def f(a):\n    # note\n    """Doc.\n\n    :param a: x\n    """\n')).toEqual([]);
  });

  it("skips implicitly concatenated and parenthesized docstrings", () => {
    expect(check('def f(a):\n    ("Doc."\n     ":param z: x")\n')).toEqual([]);
    expect(check('def f(a):\n    "Doc." ":param z: x"\n')).toEqual([]);
  });

  it("skips functions with syntax errors in the signature or docstring", () => {
    expect(check('def f(a,:\n    """Doc.\n\n    :param z: x\n    """\n')).toEqual([]);
    expect(check('def f(a):\n    """Doc.\n\n    :param z: x\n')).toEqual([]);
    expect(check('def f(a, b):\n    """Doc.\n\n    :param a: x\n    """\n    x = (\n')).toEqual(["missing:b"]);
  });

  it("still skips a signature with an error when the body has no docstring", () => {
    expect(check("def f(a,:\n    foo()\n")).toEqual([]);
    expect(check("def f(a,:\n    pass\n")).toEqual([]);
  });

  it("does not walk signatures of functions whose body does not start with a docstring", () => {
    const state = stateOf("def f(a):\n    foo()\n");
    const tree = completedSyntaxTree(state);
    const iterate = vi.spyOn(TreeCursor.prototype, "iterate");
    try {
      expect(incorrectDocstringFindings(state, tree)).toEqual([]);
      expect(iterate).not.toHaveBeenCalled();
    } finally {
      iterate.mockRestore();
    }
  });

  it("reports missing on the parameter and unexpected on the name in the docstring", () => {
    const source = 'def f(a, b):\n    """Summary.\n\n    :param a: x\n    :param z: y\n    """\n';
    const findings = incorrectDocstringFindings(stateOf(source));
    expect(findings.map(({ kind, name, from, to }) => [kind, name, from, to, source.slice(from, to)])).toEqual([
      ["missing", "b", source.indexOf("b)"), source.indexOf("b)") + 1, "b"],
      ["unexpected", "z", source.indexOf("z: y"), source.indexOf("z: y") + 1, "z"],
    ]);
  });

  it("reports findings of several functions in source order", () => {
    const source =
      'def f(a, b):\n    """Doc.\n\n    :param a: x\n    """\n\ndef g(c, d):\n    """Doc.\n\n    @param c: x\n    """\n';
    expect(check(source)).toEqual(["missing:b", "missing:d"]);
  });

  it("marks an unexpected parameter documented twice as ambiguous", () => {
    const source = 'def f(a):\n    """Doc.\n\n    :param a: x\n    :param z: one\n    :param z: two\n    """\n';
    const findings = incorrectDocstringFindings(stateOf(source));
    expect(findings.map(({ name, fix }) => [name, fix])).toEqual([
      ["z", null],
      ["z", null],
    ]);
  });

  it.each([
    [
      "reST",
      'def f(a, b):\n    """Doc.\n\n    :param a: x\n    """\n',
      'def f(a, b):\n    """Doc.\n\n    :param a: x\n    :param b:\n    """\n',
      "\n    :param b:",
    ],
    [
      "Epytext",
      'def f(a, b):\n    """Doc.\n\n    @param a: x\n    """\n',
      'def f(a, b):\n    """Doc.\n\n    @param a: x\n    @param b:\n    """\n',
      "\n    @param b:",
    ],
    [
      "Google",
      'def f(a, b):\n    """Doc.\n\n    Args:\n        a (int): x\n    """\n',
      'def f(a, b):\n    """Doc.\n\n    Args:\n        a (int): x\n        b:\n    """\n',
      "\n        b:",
    ],
    [
      "NumPy",
      'def f(a, b):\n    """Doc.\n\n    Parameters\n    ----------\n    a : int\n    """\n',
      'def f(a, b):\n    """Doc.\n\n    Parameters\n    ----------\n    a : int\n    b\n    """\n',
      "\n    b",
    ],
  ])("adds a missing parameter in %s", (_name, source, expected, insert) => {
    const fix = findingOf(source, "missing", "b").fix;
    expect(fix).not.toBeNull();
    expect(fix!.from).toBe(fix!.to);
    expect(fix!.insert).toBe(insert);
    expect(applyEdit(source, fix!)).toBe(expected);
    expect(check(expected)).toEqual([]);
  });

  it("offers no add fix in a single-quoted docstring", () => {
    const source = "def f(a, b):\n    ':param a: x'\n";
    expect(check(source)).toEqual(["missing:b"]);
    expect(findingOf(source, "missing", "b").fix).toBeNull();
  });

  it.each([
    [
      "reST",
      'def f(a):\n    """Doc.\n\n    :param a: x\n    :param z: y\n    """\n',
      'def f(a):\n    """Doc.\n\n    :param a: x\n    """\n',
      "    :param z: y\n",
    ],
    [
      "Epytext",
      'def f(a):\n    """Doc.\n\n    @param a: x\n    @param z: y\n    """\n',
      'def f(a):\n    """Doc.\n\n    @param a: x\n    """\n',
      "    @param z: y\n",
    ],
    [
      "Google",
      'def f(a):\n    """Doc.\n\n    Args:\n        a: x\n        z: first\n            more\n        b: y\n    """\n',
      'def f(a):\n    """Doc.\n\n    Args:\n        a: x\n        b: y\n    """\n',
      "        z: first\n            more\n",
    ],
    [
      "NumPy",
      'def f(a):\n    """Doc.\n\n    Parameters\n    ----------\n    a : int\n    z : str\n        Description.\n    """\n',
      'def f(a):\n    """Doc.\n\n    Parameters\n    ----------\n    a : int\n    """\n',
      "    z : str\n        Description.\n",
    ],
  ])("removes an unexpected parameter in %s", (_name, source, expected, removed) => {
    const fix = findingOf(source, "unexpected", "z").fix;
    expect(fix).not.toBeNull();
    expect(source.slice(fix!.from, fix!.to)).toBe(removed);
    expect(fix!.insert).toBe("");
    expect(applyEdit(source, fix!)).toBe(expected);
  });
});

describe("the inspection in the editor", () => {
  let facts: PythonFacts = { classes: [], suppressions: [], shadowings: [] };
  const views: EditorView[] = [];
  const reported = (count = 1) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout: 2000 });
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const mount = (doc: string, extra: Extension[] = []) => {
    const ctx: EditorDocContext = {
      doc: DOC,
      path: PATH,
      language: "python",
      uiMode: "Python",
      readOnly: false,
      virtual: false,
    };
    const view = new EditorView({
      state: completedSyntaxState(
        EditorState.create({ doc, extensions: [python, pythonIncorrectDocstringExtension(ctx), ...extra] }),
      ),
    });
    views.push(view);
    return view;
  };

  const setInspections = (overrides: Record<string, unknown>) => {
    const inspections = { profile: "default", default: overrides, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
  };

  beforeEach(() => {
    facts = { classes: [], suppressions: [], shadowings: [] };
    docPythonFacts.mockReset().mockImplementation(async () => ({ status: "ok" as const, data: facts }));
    useProject.setState({ project: null, settings: null });
  });

  afterEach(() => {
    for (const view of views.splice(0)) view.destroy();
    setFileDiagnostics(PATH, PYTHON_INCORRECT_DOCSTRING_PRODUCER, []);
    setFileDiagnostics(PATH, "Python", []);
    useProject.setState({ project: null, settings: null });
  });

  it("reports a missing parameter and adds it from the quick fix", async () => {
    const doc = 'def f(a, b):\n    """Doc.\n\n    :param a: x\n    """\n';
    const at = doc.indexOf("b)");
    const view = mount(doc);
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 9 }, end: { line: 0, col: 10 } },
        severity: "info",
        message: "Missing parameter b in docstring",
        source: "Python",
        code: ID,
      },
    ]);
    view.dispatch({ selection: { anchor: at } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Add docstring parameter 'b'", "Fix docstring"]);
    const fixes = contributedQuickFixes(view, at, at + 1);
    expect(fixes).toHaveLength(2);
    expect(fixes[0]).toMatchObject({
      id: `python.incorrectDocstring:add:${at}:${at + 1}`,
      label: "Add docstring parameter 'b'",
      quickFix: true,
    });
    expect(fixes[1]).toMatchObject({ id: "python.fixDocstring", label: "Fix docstring", quickFix: true });
    await fixes[0]!.run();
    const expected = 'def f(a, b):\n    """Doc.\n\n    :param a: x\n    :param b:\n    """\n';
    expect(view.state.doc.toString()).toBe(expected);
    expect(view.state.selection.main.head).toBe(expected.indexOf(":param b:") + ":param b:".length);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("offers a quick fix for each missing parameter at its parameter", async () => {
    const doc = 'def f(a, b, c):\n    """Doc.\n\n    :param a: x\n    """\n';
    const bAt = doc.indexOf("b,");
    const cAt = doc.indexOf("c)");
    const view = mount(doc);
    await reported(2);
    expect(contributedQuickFixes(view, bAt, bAt + 1)).toMatchObject([
      { id: `python.incorrectDocstring:add:${bAt}:${bAt + 1}`, label: "Add docstring parameter 'b'" },
      { id: "python.fixDocstring", label: "Fix docstring" },
    ]);
    expect(contributedQuickFixes(view, cAt, cAt + 1)).toMatchObject([
      { id: `python.incorrectDocstring:add:${cAt}:${cAt + 1}`, label: "Add docstring parameter 'c'" },
      { id: "python.fixDocstring", label: "Fix docstring" },
    ]);
  });

  it("reports an unexpected parameter and removes it from the quick fix", async () => {
    const doc = 'def f(a):\n    """Doc.\n\n    :param a: x\n    :param z: y\n    """\n';
    const at = doc.indexOf(":param z: y") + ":param ".length;
    const lineStart = doc.lastIndexOf("\n", at) + 1;
    const view = mount(doc);
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        range: { start: { line: 4, col: 11 }, end: { line: 4, col: 12 } },
        severity: "info",
        message: "Unexpected parameter z in docstring",
        source: "Python",
        code: ID,
      },
    ]);
    view.dispatch({ selection: { anchor: at } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual([
      "Remove docstring parameter 'z'",
      "Fix docstring",
    ]);
    const fixes = contributedQuickFixes(view, at, at + 1);
    expect(fixes).toHaveLength(2);
    expect(fixes[0]).toMatchObject({
      id: `python.incorrectDocstring:remove:${at}:${at + 1}`,
      label: "Remove docstring parameter 'z'",
      quickFix: true,
    });
    expect(fixes[1]).toMatchObject({ id: "python.fixDocstring", label: "Fix docstring", quickFix: true });
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe('def f(a):\n    """Doc.\n\n    :param a: x\n    """\n');
    expect(view.state.selection.main.head).toBe(lineStart);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    const doc = 'def f(a, b):\n    """Doc.\n\n    :param a: x\n    """\n';
    const at = doc.indexOf("b)");
    setInspections({ [ID]: { enabled: false } });
    const view = mount(doc);
    await wait(50);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    setInspections({});
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(contributedQuickFixes(view, at, at + 1)).toHaveLength(2);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, at, at + 1)).toEqual([]);
  });

  it("drops findings covered by a # noinspection comment", async () => {
    facts = {
      classes: [],
      shadowings: [],
      // Covers the first function and its docstring; the next findings are in the second function.
      suppressions: [
        { ids: ["PyIncorrectDocstring"], range: { start: { line: 0, col: 0 }, end: { line: 5, col: 7 } } },
      ],
    };
    mount(
      '# noinspection PyIncorrectDocstring\ndef f(a):\n    """Doc.\n\n    :param b: x\n    """\ndef g(c):\n    """Doc.\n\n    :param d: x\n    """\n',
    );
    await reported(2);
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        range: { start: { line: 6, col: 6 }, end: { line: 6, col: 7 } },
        message: "Missing parameter c in docstring",
        code: ID,
      },
      {
        range: { start: { line: 9, col: 11 }, end: { line: 9, col: 12 } },
        message: "Unexpected parameter d in docstring",
        code: ID,
      },
    ]);
  });

  it("leaves other diagnostics of the file untouched when it clears its own", async () => {
    const other: Diagnostic = {
      range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
      severity: "warning",
      message: "Other problem",
      source: "Python",
      code: "E1",
    };
    setFileDiagnostics(PATH, "Python", [other]);
    const view = mount('def f(a, b):\n    """Doc.\n\n    :param a: x\n    """\n');
    await reported(2);
    expect(
      diagnosticsFor(PATH)
        .map((d) => d.message)
        .sort(),
    ).toEqual(["Missing parameter b in docstring", "Other problem"].sort());
    views.splice(views.indexOf(view), 1);
    view.destroy();
    expect(diagnosticsFor(PATH).map((d) => d.message)).toEqual(["Other problem"]);
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const doc = 'def f(a, b):\n    """Doc.\n\n    :param a: x\n    """\n';
    const bAt = doc.indexOf("b)");
    const view = mount(doc);
    await reported();
    const [stale] = contributedQuickFixes(view, bAt, bAt + 1);
    expect(stale).toMatchObject({ label: "Add docstring parameter 'b'", quickFix: true });
    view.dispatch({ changes: { from: bAt, to: bAt + 1, insert: "c" } });
    expect(contributedQuickFixes(view, bAt, bAt + 1)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe('def f(a, c):\n    """Doc.\n\n    :param a: x\n    """\n');
    await vi.waitFor(
      () =>
        expect(contributedQuickFixes(view, bAt, bAt + 1).map((f) => f.label)).toEqual([
          "Add docstring parameter 'c'",
          "Fix docstring",
        ]),
      { timeout: 2000 },
    );
    const [fresh] = contributedQuickFixes(view, bAt, bAt + 1);
    await fresh!.run();
    const expected = 'def f(a, c):\n    """Doc.\n\n    :param a: x\n    :param c:\n    """\n';
    expect(view.state.doc.toString()).toBe(expected);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("does not offer fixes in a read-only editor", async () => {
    const view = mount('def f(a, b):\n    """Doc.\n\n    :param a: x\n    """\n', [EditorState.readOnly.of(true)]);
    await reported();
    const at = view.state.doc.toString().indexOf("b)");
    expect(contributedQuickFixes(view, at, at + 1)).toEqual([]);
    view.dispatch({ selection: { anchor: at } });
    expect(contributedIntentions(view)).toEqual([]);
  });

  it.each([
    [
      "reStructuredText",
      'def f(a, b):\n    """Doc.\n\n    :param a: first\n    :param z: extra\n    """\n',
      'def f(a, b):\n    """Doc.\n\n    :param a: first\n    :param b:\n    """\n',
    ],
    [
      "Epytext",
      'def f(a, b):\n    """Doc.\n\n    @param a: first\n    @param z: extra\n    """\n',
      'def f(a, b):\n    """Doc.\n\n    @param a: first\n    @param b:\n    """\n',
    ],
    [
      "Google",
      'def f(a, b):\n    """Doc.\n\n    Args:\n        a (int): first\n        z: extra\n    """\n',
      'def f(a, b):\n    """Doc.\n\n    Args:\n        a (int): first\n        b:\n    """\n',
    ],
    [
      "NumPy",
      'def f(a, b):\n    """Doc.\n\n    Parameters\n    ----------\n    a : int\n    z : str\n    """\n',
      'def f(a, b):\n    """Doc.\n\n    Parameters\n    ----------\n    a : int\n    b\n    """\n',
    ],
  ])("fixes the whole docstring in %s from one Fix docstring action", async (_name, doc, expected) => {
    const view = mount(doc);
    await reported(2);
    const at = doc.indexOf("b)");
    view.dispatch({ selection: { anchor: at } });
    const fixes = contributedQuickFixes(view, at, at + 1);
    expect(fixes.map((fix) => fix.label)).toEqual(["Add docstring parameter 'b'", "Fix docstring"]);
    const fixAll = fixes.find((fix) => fix.label === "Fix docstring");
    expect(fixAll).toMatchObject({ id: "python.fixDocstring", label: "Fix docstring", quickFix: true });
    await fixAll!.run();
    expect(view.state.doc.toString()).toBe(expected);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("replaces the last removed entry when no entry of the format remains", async () => {
    const doc = 'def f(a):\n    """Doc.\n\n    :param z: extra\n    """\n';
    const expected = 'def f(a):\n    """Doc.\n\n    :param a:\n    """\n';
    const view = mount(doc);
    await reported(2);
    view.dispatch({ selection: { anchor: doc.indexOf("Doc.") + 1 } });
    const fixAll = contributedIntentions(view).find((intention) => intention.label === "Fix docstring");
    expect(fixAll).toBeDefined();
    await fixAll!.run();
    expect(view.state.doc.toString()).toBe(expected);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("adds several missing parameters in signature order from one Fix docstring action", async () => {
    const doc = 'def f(a, omega, beta):\n    """Doc.\n\n    :param a: first\n    """\n';
    const expected =
      'def f(a, omega, beta):\n    """Doc.\n\n    :param a: first\n    :param omega:\n    :param beta:\n    """\n';
    const view = mount(doc);
    await reported(2);
    const at = doc.indexOf("omega");
    view.dispatch({ selection: { anchor: at } });
    const fixAll = contributedQuickFixes(view, at, at + 1).find((fix) => fix.label === "Fix docstring");
    expect(fixAll).toBeDefined();
    await fixAll!.run();
    expect(view.state.doc.toString()).toBe(expected);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("skips findings without a safe fix when other fixes apply", async () => {
    const doc = 'def f(a, b):\n    """Doc.\n\n    :param a: first\n    :param z: one\n    :param z: two\n    """\n';
    const expected =
      'def f(a, b):\n    """Doc.\n\n    :param a: first\n    :param z: one\n    :param z: two\n    :param b:\n    """\n';
    const view = mount(doc);
    await reported(3);
    const at = doc.indexOf("b)");
    view.dispatch({ selection: { anchor: at } });
    const fixAll = contributedQuickFixes(view, at, at + 1).find((fix) => fix.label === "Fix docstring");
    expect(fixAll).toBeDefined();
    await fixAll!.run();
    expect(view.state.doc.toString()).toBe(expected);
  });

  it("offers no Fix docstring action when there are no findings", async () => {
    const doc = 'def f(a):\n    """Doc.\n\n    :param a: first\n    """\n';
    const view = mount(doc);
    await wait(50);
    view.dispatch({ selection: { anchor: doc.indexOf("Doc.") + 1 } });
    expect(contributedIntentions(view)).toEqual([]);
    expect(contributedQuickFixes(view, 0, doc.length)).toEqual([]);
  });

  it("offers no Fix docstring action when nothing can be fixed safely", async () => {
    const doc = "def f(a, b):\n    ':param a: x'\n";
    const view = mount(doc);
    await reported();
    const inDoc = doc.indexOf(":param");
    view.dispatch({ selection: { anchor: inDoc } });
    expect(contributedIntentions(view)).toEqual([]);
    const at = doc.indexOf("b)");
    expect(contributedQuickFixes(view, at, at + 1)).toEqual([]);
    expect(contributedQuickFixes(view, inDoc, inDoc)).toEqual([]);
  });

  it("offers no Fix docstring action in a read-only editor", async () => {
    const doc = 'def f(a, b):\n    """Doc.\n\n    :param a: first\n    :param z: extra\n    """\n';
    const view = mount(doc, [EditorState.readOnly.of(true)]);
    await reported(2);
    view.dispatch({ selection: { anchor: doc.indexOf("Doc.") + 1 } });
    expect(contributedIntentions(view)).toEqual([]);
    expect(contributedQuickFixes(view, 0, doc.length)).toEqual([]);
  });

  it("offers Fix docstring inside the docstring and not for another function", async () => {
    const doc =
      'def f(a, b):\n    """Doc.\n\n    :param a: first\n    :param z: extra\n    """\n\ndef g(c):\n    """Ok."""\n';
    const view = mount(doc);
    await reported(2);
    const inside = doc.indexOf("Doc.") + 1;
    view.dispatch({ selection: { anchor: inside } });
    expect(contributedIntentions(view)).toMatchObject([
      { id: "python.fixDocstring", label: "Fix docstring", quickFix: true },
    ]);
    expect(contributedQuickFixes(view, inside, inside)).toMatchObject([
      { id: "python.fixDocstring", label: "Fix docstring", quickFix: true },
    ]);
    const other = doc.indexOf("Ok.") + 1;
    view.dispatch({ selection: { anchor: other } });
    expect(contributedIntentions(view)).toEqual([]);
    expect(contributedQuickFixes(view, other, other)).toEqual([]);
  });

  it("fixes only the function whose docstring the caret is in", async () => {
    const doc =
      'def f(a, b):\n    """Doc.\n\n    :param a: first\n    """\n\ndef g(c, d):\n    """Doc.\n\n    :param c: first\n    """\n';
    const expected =
      'def f(a, b):\n    """Doc.\n\n    :param a: first\n    :param b:\n    """\n\ndef g(c, d):\n    """Doc.\n\n    :param c: first\n    """\n';
    const view = mount(doc);
    await reported(2);
    view.dispatch({ selection: { anchor: doc.indexOf("Doc.") + 1 } });
    const fixAll = contributedIntentions(view).find((intention) => intention.label === "Fix docstring");
    expect(fixAll).toBeDefined();
    await fixAll!.run();
    expect(view.state.doc.toString()).toBe(expected);
    await vi.waitFor(
      () =>
        expect(diagnosticsFor(PATH).map((diagnostic) => diagnostic.message)).toEqual([
          "Missing parameter d in docstring",
        ]),
      { timeout: 2000 },
    );
  });

  it("does not apply a stale Fix docstring action after the document changes", async () => {
    const doc = 'def f(a, b):\n    """Doc.\n\n    :param a: first\n    :param z: extra\n    """\n';
    const change = doc.indexOf("extra");
    const view = mount(doc);
    await reported(2);
    view.dispatch({ selection: { anchor: doc.indexOf("Doc.") + 1 } });
    const fixAll = contributedIntentions(view).find((intention) => intention.label === "Fix docstring");
    expect(fixAll).toBeDefined();
    view.dispatch({ changes: { from: change, to: change + "extra".length, insert: "other" } });
    await fixAll!.run();
    expect(view.state.doc.toString()).toBe(doc.replace("extra", "other"));
  });

  it("installs for editable Python documents only", () => {
    const ctx = (patch: Partial<EditorDocContext> = {}): EditorDocContext => ({
      doc: DOC,
      path: PATH,
      language: "python",
      uiMode: "Python",
      readOnly: false,
      virtual: false,
      ...patch,
    });
    expect(pythonIncorrectDocstringExtension(ctx())).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "typescript" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(pythonIncorrectDocstringExtension(ctx(patch))).toEqual([]);
  });
});

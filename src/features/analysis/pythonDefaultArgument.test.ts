import { indentUnit } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { TreeCursor } from "@lezer/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { PYTHON_DEFAULT_ARGUMENT_INSPECTION as ID, PYTHON_DEFAULT_ARGUMENT_PRODUCER } from "@/platform/inspections";
import type { Diagnostic, PythonFacts, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState, completedSyntaxTree } from "@/test/syntax";
import {
  defaultArgumentFindings,
  pythonDefaultArgumentExtension,
  type DefaultArgumentChange,
} from "./pythonDefaultArgument";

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

const stateOf = (source: string) =>
  completedSyntaxState(EditorState.create({ doc: source, extensions: [python, indentUnit.of("    ")] }));

/** Each finding as the default value it covers, in source order. */
function check(source: string): string[] {
  return defaultArgumentFindings(stateOf(source)).map(({ from, to }) => source.slice(from, to));
}

function applyChanges(source: string, changes: readonly DefaultArgumentChange[]): string {
  let out = source;
  for (const change of [...changes].sort((a, b) => b.from - a.from || b.to - a.to))
    out = out.slice(0, change.from) + change.insert + out.slice(change.to);
  return out;
}

function fixed(source: string): string {
  const finding = defaultArgumentFindings(stateOf(source))[0];
  if (!finding || !finding.changes) throw new Error("expected a quick fix");
  return applyChanges(source, finding.changes);
}

function changesOf(source: string): DefaultArgumentChange[] | null {
  return defaultArgumentFindings(stateOf(source))[0]?.changes ?? null;
}

describe("default argument", () => {
  it.each([
    ["a list literal", "def f(x=[]):\n    pass\n", "[]"],
    ["a non-empty list", "def f(x=[1, 2]):\n    pass\n", "[1, 2]"],
    ["a dict literal", "def f(x={}):\n    pass\n", "{}"],
    ["a dict entry literal", 'def f(x={"a": 1}):\n    pass\n', '{"a": 1}'],
    ["a set literal", "def f(x={1, 2}):\n    pass\n", "{1, 2}"],
    ["a list comprehension", "def f(x=[i for i in y]):\n    pass\n", "[i for i in y]"],
    ["a dict comprehension", "def f(x={i: i for i in y}):\n    pass\n", "{i: i for i in y}"],
    ["a set comprehension", "def f(x={i for i in y}):\n    pass\n", "{i for i in y}"],
    ["an empty list call", "def f(x=list()):\n    pass\n", "list()"],
    ["an empty dict call with space", "def f(x=dict( )):\n    pass\n", "dict( )"],
    ["an empty set call", "def f(x=set()):\n    pass\n", "set()"],
    ["a parenthesized list", "def f(x=([])):\n    pass\n", "([])"],
  ])("reports %s", (_name, source, expected) => {
    expect(check(source)).toEqual([expected]);
  });

  it("reports each defaulted parameter in functions, methods and nested functions", () => {
    expect(check("def f(a={}, b: list = [1]):\n    return a, b\n")).toEqual(["{}", "[1]"]);
    expect(check("class C:\n    async def m(self, x=[]) -> None:\n        pass\n")).toEqual(["[]"]);
    expect(check("def outer(x=list()):\n    def inner(y={}):\n        pass\n")).toEqual(["list()", "{}"]);
  });

  it("reports the default value range with its parameter name and text", () => {
    const source = "def f(x: list = []):\n    return x\n";
    const from = source.indexOf("[]");
    expect(
      defaultArgumentFindings(stateOf(source)).map(({ from, to, name, defaultValue }) => ({
        from,
        to,
        name,
        defaultValue,
      })),
    ).toEqual([{ from, to: from + 2, name: "x", defaultValue: "[]" }]);
  });

  it.each([
    ["an empty tuple", "def f(x=()):\n    pass\n"],
    ["a tuple literal", "def f(x=(1, 2)):\n    pass\n"],
    ["a number", "def f(x=1):\n    pass\n"],
    ["a float", "def f(x=1.5):\n    pass\n"],
    ["a string", 'def f(x="s"):\n    pass\n'],
    ["bytes", 'def f(x=b"x"):\n    pass\n'],
    ["None", "def f(x=None):\n    pass\n"],
    ["True", "def f(x=True):\n    pass\n"],
    ["False", "def f(x=False):\n    pass\n"],
    ["Ellipsis", "def f(x=...):\n    pass\n"],
    ["tuple()", "def f(x=tuple()):\n    pass\n"],
    ["frozenset()", "def f(x=frozenset()):\n    pass\n"],
    ["a bound value", "def f(x=list):\n    pass\n"],
    ["a call with an argument", "def f(x=list(1)):\n    pass\n"],
    ["a call with keyword arguments", "def f(x=dict(a=1)):\n    pass\n"],
    ["a custom type", "def f(x=MyList()):\n    pass\n"],
    ["a collections factory", "def f(x=collections.defaultdict(list)):\n    pass\n"],
    ["an attribute call", "def f(x=builtins.list()):\n    pass\n"],
    ["a generator expression", "def f(x=(i for i in y)):\n    pass\n"],
    ["a lambda parameter", "f = lambda x=[]: x\n"],
    ["a call built from a list", "def f(x=[] + [1]):\n    pass\n"],
  ])("leaves %s alone", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it.each([
    ["an assignment", "list = []\ndef f(x=list()):\n    pass\n"],
    ["a function", "def list():\n    pass\ndef f(x=list()):\n    pass\n"],
    ["a class", "class dict:\n    pass\ndef f(x=dict()):\n    pass\n"],
    ["a parameter", "def g(set):\n    pass\ndef f(x=set()):\n    pass\n"],
    ["an import", "from mod import list\ndef f(x=list()):\n    pass\n"],
    ["a dotted import", "import list.sub\ndef f(x=list()):\n    pass\n"],
    ["an import alias", "import mod as dict\ndef f(x=dict()):\n    pass\n"],
    ["a parenthesized import", "from mod import (list, dict)\ndef f(x=list(), y=dict()):\n    pass\n"],
    ["a binding in the function", "def f(x=list()):\n    list = 1\n"],
    ["a match capture", "match value:\n    case list:\n        pass\ndef f(x=list()):\n    pass\n"],
    ["a type alias", "type dict = int\ndef f(x=dict()):\n    pass\n"],
  ])("ignores a call to a builtin shadowed by %s", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("uses the real builtin when an import is aliased to another name", () => {
    expect(check("from mod import list as other\ndef f(x=list()):\n    pass\n")).toEqual(["list()"]);
  });

  it("still reports literals when a builtin name is shadowed", () => {
    expect(check("list = []\ndef f(x=[]):\n    pass\n")).toEqual(["[]"]);
  });

  it.each([
    ["a comment inside a list", "def f(x=[  # c\n]):\n    pass\n"],
    ["a comment after the default", "def f(x=[]  # c\n):\n    pass\n"],
    ["a comment in an annotation", "def f(x: list  # c\n = []):\n    pass\n"],
    ["an incomplete list", "def f(x=[1,):\n    pass\n"],
    ["a missing closing parenthesis", "def f(x=[]\n    pass\n"],
    ["a missing default", "def f(x=):\n    pass\n"],
  ])("leaves a parameter with %s alone", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("replaces the default with None and inserts a guard at the top of the body", () => {
    expect(fixed("def f(x=[]):\n    return x\n")).toBe(
      "def f(x=None):\n    if x is None:\n        x = []\n    return x\n",
    );
    expect(fixed("async def f(x=[]):\n    return x\n")).toBe(
      "async def f(x=None):\n    if x is None:\n        x = []\n    return x\n",
    );
  });

  it("drops a parameter annotation when replacing the parameter", () => {
    expect(fixed("def f(x: list = []):\n    return x\n")).toBe(
      "def f(x=None):\n    if x is None:\n        x = []\n    return x\n",
    );
  });

  it("inserts the guard after a docstring and leading init calls", () => {
    expect(fixed('def f(x=[]):\n    """Doc."""\n    return x\n')).toBe(
      'def f(x=None):\n    """Doc."""\n    if x is None:\n        x = []\n    return x\n',
    );
    expect(
      fixed(
        "class C(Base):\n" +
          "    def __init__(self, x=[]):\n" +
          "        super().__init__()\n" +
          "        self.x = x\n",
      ),
    ).toBe(
      "class C(Base):\n" +
        "    def __init__(self, x=None):\n" +
        "        super().__init__()\n" +
        "        if x is None:\n" +
        "            x = []\n" +
        "        self.x = x\n",
    );
    expect(
      fixed(
        "class C(Base):\n" +
          "    def __init__(self, x=[]):\n" +
          '        """Doc."""\n' +
          "        super().__init__()\n" +
          "        self.x = x\n",
      ),
    ).toBe(
      "class C(Base):\n" +
        "    def __init__(self, x=None):\n" +
        '        """Doc."""\n' +
        "        super().__init__()\n" +
        "        if x is None:\n" +
        "            x = []\n" +
        "        self.x = x\n",
    );
  });

  it("replaces a pass placeholder", () => {
    expect(fixed("def f(x=[]):\n    pass\n")).toBe("def f(x=None):\n    if x is None:\n        x = []\n");
    expect(fixed('def f(x=[]):\n    """Doc."""\n    pass\n')).toBe(
      'def f(x=None):\n    """Doc."""\n    if x is None:\n        x = []\n',
    );
  });

  it("expands a simple one-line suite", () => {
    expect(fixed("def f(x=[]): pass\n")).toBe("def f(x=None):\n    if x is None:\n        x = []\n");
    expect(fixed("def f(x=[]): return x\n")).toBe("def f(x=None):\n    if x is None:\n        x = []\n    return x\n");
    expect(fixed('def f(x=[]): "Doc."\n')).toBe('def f(x=None):\n    "Doc."\n    if x is None:\n        x = []\n');
  });

  it("offers no fix when a one-line suite or the body cannot be rewritten safely", () => {
    expect(changesOf("def f(x=[]): pass; return x\n")).toBeNull();
    expect(changesOf("def f(x=[]): pass  # c\n")).toBeNull();
    expect(changesOf("def f(x=[]):\n")).toBeNull();
    expect(changesOf("def f(x=[]):\n    return [\n")).toBeNull();
    expect(changesOf("def f(x=[]):\nreturn x\n")).toBeNull();
  });

  it("inserts the guard before an init call that reads the parameter", () => {
    const init = (params: string, ...body: string[]) =>
      ["class C(Base):", `    def __init__(${params}):`, ...body.map((line) => `        ${line}`), ""].join("\n");
    const guard = ["if x is None:", "    x = []"];
    expect(fixed(init("self, x=[]", '"""Doc."""', "super().__init__(x)"))).toBe(
      init("self, x=None", '"""Doc."""', ...guard, "super().__init__(x)"),
    );
    expect(fixed(init("self, x=[]", "A.__init__(self)", "B.__init__(self, items=x)"))).toBe(
      init("self, x=None", "A.__init__(self)", ...guard, "B.__init__(self, items=x)"),
    );
    // The name of an argument reads nothing, but the guard is as good before the call.
    expect(fixed(init("self, x=[]", "super().__init__(x=1)"))).toBe(
      init("self, x=None", ...guard, "super().__init__(x=1)"),
    );
  });

  it.each([
    ["a loop variable", "for i in y:\n    def f(x=[i]):\n        return x\n"],
    ["a name set in the same loop", "while y:\n    n = y.pop()\n    def f(x=[n]):\n        return x\n"],
    ["a class attribute", "class C:\n    n = 1\n    def f(self, x=[n]):\n        return x\n"],
    ["another parameter", "def f(n, x=[n]):\n    return x\n"],
    ["a name the body sets", "def f(x=[n]):\n    n = 1\n    return x\n"],
    ["a name set again later", "n = 1\ndef f(x=[n]):\n    return x\nn = 2\n"],
    ["a name changed later", "n = 1\ndef f(x=[n]):\n    return x\nn += 1\n"],
    ["a global another function sets", "n = 1\ndef f(x=[n]):\n    return x\ndef g():\n    global n\n    n = 2\n"],
    [
      "a name an enclosing function sets later",
      "def g(n):\n    def f(x=[n]):\n        return x\n    n = 2\n    return f\n",
    ],
    ["a comprehension over a loop variable", "for i in y:\n    def f(x=[j for j in i]):\n        return x\n"],
    ["an assignment expression", "def f(x=[n := 1]):\n    return x\n"],
    ["a name `:=` sets in the body", "def f(x=[n]):\n    return any((n := v) for v in x)\n"],
    ["a name `:=` sets later", "n = 1\ndef f(x=[n]):\n    return x\nany((n := v) for v in y)\n"],
    ["a name `:=` sets in a list later", "n = 1\ndef f(x=[n]):\n    return x\n[(n := v) for v in y]\n"],
    ["await", "async def g():\n    def f(x=[await y]):\n        return x\n"],
    ["yield", "def g():\n    def f(x=[(yield 1)]):\n        return x\n"],
    ["an asynchronous comprehension", "async def g():\n    def f(x=[i async for i in y]):\n        return x\n"],
  ])("reports a default with %s without a fix", (_name, source) => {
    expect(check(source)).toHaveLength(1);
    expect(changesOf(source)).toBeNull();
  });

  it.each([
    ["a constant", "N = 1\ndef f(x=[N]):\n    return x\n"],
    ["a constant after a loop", "for n in y:\n    pass\ndef f(x=[n]):\n    return x\n"],
    ["an imported name", "from a import N\ndef f(x=[N]):\n    return x\n"],
    ["a name the file doesn't set", "def f(x=[print]):\n    return x\n"],
    ["a parameter of the enclosing function", "def g(n):\n    def f(x=[n]):\n        return x\n    return f\n"],
    ["its own comprehension variable", "for i in y:\n    def f(i, x=[i for i in range(3)]):\n        return x\n"],
    ["a name another function uses", "N = 1\ndef f(x=[N]):\n    return x\ndef g(N):\n    return N\n"],
    ["an attribute of another class", "N = 1\ndef f(x=[N]):\n    return x\nclass C:\n    N = 2\n"],
  ])("offers the fix for a default with %s", (_name, source) => {
    expect(changesOf(source)).not.toBeNull();
  });

  it("offers a separate fix for each mutable parameter", () => {
    const source = "def f(a={}, b=[]):\n    return a, b\n";
    const findings = defaultArgumentFindings(stateOf(source));
    expect(findings.map((finding) => finding.name)).toEqual(["a", "b"]);
    expect(findings.map((finding) => finding.changes !== null)).toEqual([true, true]);
    expect(applyChanges(source, findings[1]!.changes!)).toBe(
      "def f(a={}, b=None):\n    if b is None:\n        b = []\n    return a, b\n",
    );
  });

  it("does not walk parameter subtrees that are not mutable defaults", () => {
    const state = stateOf("def f(a=1, b=None):\n    pass\n");
    const tree = completedSyntaxTree(state);
    const iterate = vi.spyOn(TreeCursor.prototype, "iterate");
    try {
      expect(defaultArgumentFindings(state, tree)).toEqual([]);
      expect(iterate).not.toHaveBeenCalled();
    } finally {
      iterate.mockRestore();
    }
  });

  it("walks a function body once for several mutable parameters", () => {
    const state = stateOf("def f(a=[], b={}):\n    return a, b\n");
    const tree = completedSyntaxTree(state);
    const iterate = vi.spyOn(TreeCursor.prototype, "iterate");
    try {
      expect(defaultArgumentFindings(state, tree).map((finding) => finding.name)).toEqual(["a", "b"]);
      const bodyWalks = iterate.mock.contexts.filter((cursor) => (cursor as TreeCursor).name === "Body");
      expect(bodyWalks).toHaveLength(1);
    } finally {
      iterate.mockRestore();
    }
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
        EditorState.create({
          doc,
          extensions: [python, indentUnit.of("    "), pythonDefaultArgumentExtension(ctx), ...extra],
        }),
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
    setFileDiagnostics(PATH, PYTHON_DEFAULT_ARGUMENT_PRODUCER, []);
    setFileDiagnostics(PATH, "Python", []);
    useProject.setState({ project: null, settings: null });
  });

  it("reports a mutable default and rewrites it from the quick fix", async () => {
    const view = mount("def f(x=[]):\n    return x\n");
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 8 }, end: { line: 0, col: 10 } },
        severity: "warning",
        message: "Default argument value is mutable",
        source: "Python",
        code: ID,
      },
    ]);
    view.dispatch({ selection: { anchor: 7 } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Replace mutable default argument"]);
    const fixes = contributedQuickFixes(view, 8, 10);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: "python.defaultArgument:8:10",
      label: "Replace mutable default argument",
      quickFix: true,
    });
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("def f(x=None):\n    if x is None:\n        x = []\n    return x\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const view = mount("def f(x=[]):\n    return x\n");
    await wait(50);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    setInspections({});
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(contributedQuickFixes(view, 8, 10)).toHaveLength(1);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 8, 10)).toEqual([]);
  });

  it("drops defaults covered by a # noinspection comment", async () => {
    facts = {
      classes: [],
      shadowings: [],
      suppressions: [{ ids: ["PyDefaultArgument"], range: { start: { line: 0, col: 0 }, end: { line: 1, col: 8 } } }],
    };
    mount("def f(x=[]):\n    pass\n\ndef g(y=[]):\n    pass\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 3, col: 8 }, end: { line: 3, col: 10 } }, code: ID },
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
    const view = mount("def f(x=[]):\n    return x\n");
    await reported(2);
    expect(
      diagnosticsFor(PATH)
        .map((d) => d.message)
        .sort(),
    ).toEqual(["Default argument value is mutable", "Other problem"].sort());
    views.splice(views.indexOf(view), 1);
    view.destroy();
    expect(diagnosticsFor(PATH).map((d) => d.message)).toEqual(["Other problem"]);
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount("def f(x=[]):\n    return x\n");
    await reported();
    const [stale] = contributedQuickFixes(view, 8, 10);
    expect(stale).toMatchObject({ label: "Replace mutable default argument", quickFix: true });
    view.dispatch({ changes: { from: 8, to: 10, insert: "[0]" } });
    expect(contributedQuickFixes(view, 8, 10)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe("def f(x=[0]):\n    return x\n");
    await vi.waitFor(
      () =>
        expect(contributedQuickFixes(view, 8, 11).map((f) => f.label)).toEqual(["Replace mutable default argument"]),
      { timeout: 2000 },
    );
    const [fresh] = contributedQuickFixes(view, 8, 11);
    await fresh!.run();
    expect(view.state.doc.toString()).toBe("def f(x=None):\n    if x is None:\n        x = [0]\n    return x\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("does not offer fixes in a read-only editor", async () => {
    const view = mount("def f(x=[]):\n    return x\n", [EditorState.readOnly.of(true)]);
    await reported();
    expect(contributedQuickFixes(view, 8, 10)).toEqual([]);
    expect(contributedIntentions(view)).toEqual([]);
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
    expect(pythonDefaultArgumentExtension(ctx())).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "typescript" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(pythonDefaultArgumentExtension(ctx(patch))).toEqual([]);
  });
});

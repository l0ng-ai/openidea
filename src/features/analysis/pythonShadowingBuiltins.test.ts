import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { PYTHON_SHADOWING_BUILTINS_INSPECTION as ID, PYTHON_SHADOWING_BUILTINS_PRODUCER } from "@/platform/inspections";
import type { Diagnostic, PythonFacts, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState, completedSyntaxTree } from "@/test/syntax";
import { defaultArgumentFindings } from "./pythonDefaultArgument";
import { collectBindings, pythonShadowingBuiltinsExtension, shadowingBuiltinFindings } from "./pythonShadowingBuiltins";

const mocks = vi.hoisted(() => ({
  docPythonFacts: vi.fn<(doc: number) => Promise<unknown>>(),
  startRename: vi.fn<(view: unknown) => Promise<void>>(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: { ...actual.commands, docPythonFacts: (doc: number) => mocks.docPythonFacts(doc) },
  };
});
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
vi.mock("@/editor/lsp/lsp", async () => {
  const { Facet } = await import("@codemirror/state");
  return {
    lspRequest: (run: () => Promise<unknown>) => run(),
    lspDoc: Facet.define(),
  };
});
vi.mock("@/editor/lsp/rename", () => ({
  startRename: (view: unknown) => mocks.startRename(view),
}));
vi.mock("@/editor/lsp/hint", () => ({ showHint: vi.fn() }));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const PATH = "/p/a.py";
const DOC = 7;

const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [python] }));

/** Each finding as the source text it covers, in source order. */
function found(source: string): string[] {
  return shadowingBuiltinFindings(stateOf(source)).map(({ from, to }) => source.slice(from, to));
}

describe("shadowing built-in names", () => {
  it.each([
    ["a module assignment", "list = []\n", "list"],
    ["a function definition", "def list():\n    pass\n", "list"],
    ["an async function definition", "async def print():\n    pass\n", "print"],
    ["a nested function definition", "def outer():\n    def list():\n        pass\n", "list"],
    ["a class definition", "class dict:\n    pass\n", "dict"],
    ["a function parameter", "def f(id):\n    pass\n", "id"],
    ["a keyword-only parameter", "def f(*, max):\n    pass\n", "max"],
    ["a lambda parameter", "f = lambda min: min\n", "min"],
    ["a tuple unpacking target", "id, max = 1, 2\n", "id, max"],
    ["a nested tuple and list unpacking target", "id, [max, (x, len)] = y\n", "id, max, len"],
    ["a starred target", "*list, x = y\n", "list"],
    ["an annotated assignment", "bin: int = 1\n", "bin"],
    ["an annotated assignment without a value", "sum: int\n", "sum"],
    ["an augmented assignment", "len += 1\n", "len"],
    ["a chained assignment", "x = open = 1\n", "open"],
    ["a for target", "for id in xs:\n    pass\n", "id"],
    ["a for tuple target", "for id, max in xs:\n    pass\n", "id, max"],
    ["an async for target", "async def f():\n    async for list in xs:\n        pass\n", "list"],
    ["a with target", "with open(f) as input:\n    pass\n", "input"],
    ["several with targets", "with a as list, b as dict:\n    pass\n", "list, dict"],
    ["an async with target", "async def f():\n    async with a as list:\n        pass\n", "list"],
    ["an except target", "try:\n    pass\nexcept E as list:\n    pass\n", "list"],
    ["an except* target", "try:\n    pass\nexcept* E as id:\n    pass\n", "id"],
    ["a walrus target", "if (id := 1):\n    pass\n", "id"],
    ["a list comprehension target", "[x for list in xs]\n", "list"],
    ["a dict comprehension target", "{x: y for list in xs}\n", "list"],
    ["a generator comprehension target", "(x for id in xs)\n", "id"],
    ["a set comprehension target", "{x for map in xs}\n", "map"],
    ["a nested comprehension target", "[[y for list in x] for x in xs]\n", "list"],
    ["a double-underscore built-in", "__import__ = 1\n", "__import__"],
  ])("reports %s", (_name, source, expected) => {
    expect(found(source)).toEqual(expected.split(", "));
  });

  it("reports the name token and built-in name", () => {
    expect(shadowingBuiltinFindings(stateOf("def f(list):\n    pass\n"))).toEqual([{ from: 6, to: 10, name: "list" }]);
  });

  it.each([
    ["a name with one leading underscore", "_list = 1\n"],
    ["class body assignments", "class C:\n    list = 1\n"],
    ["class methods", "class C:\n    def dict(self):\n        pass\n"],
    ["nested classes in a class body", "class A:\n    class dict:\n        pass\n"],
    ["attribute and subscript assignment targets", "obj.id = 1\nd[list] = 1\nobj.id += 1\nd[id] += 1\n"],
    ["attribute and subscript for targets", "for obj.id in xs:\n    pass\nfor d[id] in xs:\n    pass\n"],
    ["imports", "import list\nimport os as id\nfrom m import dict as max\nfrom . import print\n"],
    ["star arguments", "def f(*list, **dict):\n    pass\n"],
    ["a built-in used as a default value", "def f(a=list):\n    pass\n"],
    ["a built-in used as an annotation", "def f(a: list) -> dict:\n    pass\n"],
    ["lambda defaults", "f = lambda a=list, b=id: a\n"],
    ["keyword argument names in calls", "f(list=1)\n"],
    ["names in expressions and attributes", "x = obj.list + len(a) + list[0]\n"],
    ["delete statements", "del list\n"],
    ["match captures", "match x:\n    case list:\n        pass\n"],
    ["type aliases", "type list = int\n"],
  ])("leaves %s alone", (_name, source) => {
    expect(found(source)).toEqual([]);
  });

  // PyCharm's inspection reports every visited declaration with a built-in name: the built-in it
  // resolves to lives in the typeshed builtins file, so same-file bindings do not suppress it.
  it("reports a module-level assignment and a parameter that shadows it", () => {
    expect(found("list = []\ndef f(list):\n    pass\n")).toEqual(["list", "list"]);
  });

  it("reports a binding in an outer scope and one in a nested scope", () => {
    expect(found("def f():\n    list = 1\n    def g():\n        list = 2\n")).toEqual(["list", "list"]);
  });

  it("reports a parameter and an inner binding that repeats its name", () => {
    expect(found("def f(list):\n    def g():\n        list = 1\n")).toEqual(["list", "list"]);
  });

  it("reports repeated declarations in one scope", () => {
    expect(found("list = 1\nlist = 2\n")).toEqual(["list", "list"]);
    expect(found("def f(list):\n    list = []\n")).toEqual(["list", "list"]);
  });

  it("reports an assignment after an import of the same built-in name", () => {
    expect(found("import list\ndef f():\n    list = 1\n")).toEqual(["list"]);
  });

  it("reports comprehension and lambda targets that repeat an outer binding", () => {
    expect(found("def f():\n    list = 1\n    return [x for list in xs]\n")).toEqual(["list", "list"]);
    expect(found("def f():\n    list = 1\n    return lambda list: list\n")).toEqual(["list", "list"]);
  });

  it("reports a method parameter that repeats a class attribute", () => {
    expect(found("class C:\n    list = 1\n    def f(self, list):\n        pass\n")).toEqual(["list"]);
  });
});

describe("collectBindings", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the same bindings for the same tree and fresh bindings for a new parse", () => {
    const source = "list = []\ndef f(max):\n    id = max\n";
    const state = stateOf(source);
    const tree = completedSyntaxTree(state);
    const bindings = collectBindings(tree, state.doc);
    expect(bindings.map((binding) => binding.name)).toEqual(["list", "f", "max", "id"]);
    expect(collectBindings(tree, state.doc)).toBe(bindings);

    const fresh = stateOf(source);
    const freshTree = completedSyntaxTree(fresh);
    expect(freshTree).not.toBe(tree);
    const freshBindings = collectBindings(freshTree, fresh.doc);
    expect(freshBindings).not.toBe(bindings);
    expect(freshBindings.map((binding) => binding.name)).toEqual(["list", "f", "max", "id"]);
  });

  it("skips the walk on a cache hit and walks again for a new parse", () => {
    const source = "list = []\n";
    const state = stateOf(source);
    const tree = completedSyntaxTree(state);
    const slice = vi.spyOn(state.doc, "sliceString");
    expect(collectBindings(tree, state.doc).map((binding) => binding.name)).toEqual(["list"]);
    const calls = slice.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    collectBindings(tree, state.doc);
    expect(slice).toHaveBeenCalledTimes(calls);

    const fresh = stateOf(source);
    const freshTree = completedSyntaxTree(fresh);
    const freshSlice = vi.spyOn(fresh.doc, "sliceString");
    collectBindings(freshTree, fresh.doc);
    expect(freshSlice.mock.calls.length).toBeGreaterThan(0);
  });

  it("walks the bindings once when both inspections run on the same tree", () => {
    const source = "def f(list=[], max=dict()):\n    pass\n";
    const shadowState = stateOf(source);
    const shadowTree = completedSyntaxTree(shadowState);
    const shadowSlice = vi.spyOn(shadowState.doc, "sliceString");
    shadowingBuiltinFindings(shadowState, shadowTree);
    const walkCalls = shadowSlice.mock.calls.length;
    expect(walkCalls).toBeGreaterThan(0);

    const defaultState = stateOf(source);
    const defaultTree = completedSyntaxTree(defaultState);
    const defaultSlice = vi.spyOn(defaultState.doc, "sliceString");
    defaultArgumentFindings(defaultState, defaultTree);
    const defaultCalls = defaultSlice.mock.calls.length;

    const bothState = stateOf(source);
    const bothTree = completedSyntaxTree(bothState);
    const bothSlice = vi.spyOn(bothState.doc, "sliceString");
    shadowingBuiltinFindings(bothState, bothTree);
    defaultArgumentFindings(bothState, bothTree);
    expect(bothSlice.mock.calls.length).toBe(defaultCalls);
    expect(bothSlice.mock.calls.length).toBeLessThan(walkCalls + defaultCalls);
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
        EditorState.create({ doc, extensions: [python, pythonShadowingBuiltinsExtension(ctx), ...extra] }),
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
    mocks.docPythonFacts.mockReset().mockImplementation(async () => facts);
    mocks.startRename.mockReset();
    mocks.startRename.mockResolvedValue(undefined);
    useProject.setState({ project: null, settings: null });
  });

  afterEach(() => {
    for (const view of views.splice(0)) view.destroy();
    setFileDiagnostics(PATH, PYTHON_SHADOWING_BUILTINS_PRODUCER, []);
    setFileDiagnostics(PATH, "Python", []);
    useProject.setState({ project: null, settings: null });
    mocks.docPythonFacts.mockReset();
    mocks.startRename.mockReset();
  });

  it("reports a shadowing built-in and offers Rename from the quick fix", async () => {
    const view = mount("list = []\n");
    await reported();
    expect(mocks.docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 4 } },
        severity: "info",
        message: "Shadows built-in name 'list'",
        source: "Python",
        code: ID,
      },
    ]);
    view.dispatch({ selection: { anchor: 2 } });
    expect(contributedIntentions(view).map((i) => i.id)).toEqual(["python.shadowingBuiltins.rename:0:4"]);
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Rename element"]);
    const fixes = contributedQuickFixes(view, 0, 4);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: "python.shadowingBuiltins.rename:0:4",
      label: "Rename element",
      quickFix: true,
    });
    await fixes[0]!.run();
    expect(mocks.startRename).toHaveBeenCalledTimes(1);
    expect(mocks.startRename.mock.calls[0]![0]).toBe(view);
    expect(view.state.selection.main.head).toBe(0);
    expect(view.state.selection.main.anchor).toBe(4);
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const view = mount("list = []\n");
    await wait(50);
    expect(mocks.docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    setInspections({});
    await reported();
    expect(mocks.docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(contributedQuickFixes(view, 0, 4)).toHaveLength(1);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 0, 4)).toEqual([]);
  });

  it("drops names covered by a # noinspection comment", async () => {
    facts = {
      classes: [],
      shadowings: [],
      suppressions: [{ ids: ["PyShadowingBuiltins"], range: { start: { line: 0, col: 0 }, end: { line: 1, col: 4 } } }],
    };
    mount("# noinspection PyShadowingBuiltins\nlist = []\ndict = {}\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 2, col: 0 }, end: { line: 2, col: 4 } }, code: ID },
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
    const view = mount("list = []\n");
    await reported(2);
    expect(
      diagnosticsFor(PATH)
        .map((d) => d.message)
        .sort(),
    ).toEqual(["Other problem", "Shadows built-in name 'list'"].sort());
    views.splice(views.indexOf(view), 1);
    view.destroy();
    expect(diagnosticsFor(PATH).map((d) => d.message)).toEqual(["Other problem"]);
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount("list = []\n");
    await reported();
    const [stale] = contributedQuickFixes(view, 0, 4);
    expect(stale).toMatchObject({ label: "Rename element", quickFix: true });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "# changed\n" } });
    expect(contributedQuickFixes(view, 0, 4)).toEqual([]);
    await stale!.run();
    expect(mocks.startRename).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("list = []\n# changed\n");
    await vi.waitFor(() => expect(contributedQuickFixes(view, 0, 4).map((f) => f.label)).toEqual(["Rename element"]), {
      timeout: 2000,
    });
    const [fresh] = contributedQuickFixes(view, 0, 4);
    await fresh!.run();
    expect(mocks.startRename).toHaveBeenCalledTimes(1);
    expect(view.state.selection.main.head).toBe(0);
    expect(view.state.selection.main.anchor).toBe(4);
  });

  it("does not offer fixes in a read-only editor", async () => {
    const view = mount("list = []\n", [EditorState.readOnly.of(true)]);
    await reported();
    expect(contributedQuickFixes(view, 0, 4)).toEqual([]);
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
    expect(pythonShadowingBuiltinsExtension(ctx())).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "typescript" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(pythonShadowingBuiltinsExtension(ctx(patch))).toEqual([]);
  });
});

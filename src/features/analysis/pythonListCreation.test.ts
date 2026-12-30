import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { PYTHON_LIST_CREATION_INSPECTION as ID, PYTHON_LIST_CREATION_PRODUCER } from "@/platform/inspections";
import type { Diagnostic, PythonFacts, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { listCreationFindings, pythonListCreationExtension } from "./pythonListCreation";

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

/** Each finding as `assignment -> replacement`, in source order. */
function check(source: string): string[] {
  return listCreationFindings(stateOf(source)).map(
    ({ from, to, replacement }) => `${source.slice(from, to)} -> ${replacement}`,
  );
}

describe("list creation", () => {
  it("stops at an argument that reads the list", () => {
    expect(check("a = []\na.append(1)\na.append(len(a))\na.append(2)\n")).toEqual(["a = [] -> a = [1]"]);
    expect(check("a = [1]\na.append(a[0])\n")).toEqual([]);
    expect(check("a = []\na.append(lambda: a)\n")).toEqual([]);
    expect(check("a = []\na.append(b.a)\n")).toEqual(["a = [] -> a = [b.a]"]);
  });

  it.each([
    ["an empty literal and one append", "a = []\na.append(1)\n", "a = [] -> a = [1]"],
    [
      "an empty literal and several appends",
      "a = []\na.append(1)\na.append(x + 1)\na.append(f(y))\n",
      "a = [] -> a = [1, x + 1, f(y)]",
    ],
    ["a non-empty literal and an append", "a = [1]\na.append(2)\n", "a = [1] -> a = [1, 2]"],
    [
      "several existing elements and appends",
      "items = [1, 2]\nitems.append(3)\nitems.append(4)\n",
      "items = [1, 2] -> items = [1, 2, 3, 4]",
    ],
    ["a starred existing element", "a = [*xs]\na.append(1)\n", "a = [*xs] -> a = [*xs, 1]"],
    ["a trailing comma in the literal", "a = [1,]\na.append(2)\n", "a = [1,] -> a = [1, 2]"],
    ["a trailing comma in the call", "a = []\na.append(1,)\n", "a = [] -> a = [1]"],
    ["a string containing a hash", 'a = []\na.append("#")\n', 'a = [] -> a = ["#"]'],
    ["a call with inner spaces", "a = []\na.append( 1 )\na.append(2)\n", "a = [] -> a = [1, 2]"],
    ["a list at the end of the document", "a = []\na.append(1)", "a = [] -> a = [1]"],
    ["a list inside a function body", "def f():\n    a = []\n    a.append(1)\n", "a = [] -> a = [1]"],
    ["a list inside an if body", "if x:\n    a = []\n    a.append(1)\n", "a = [] -> a = [1]"],
  ])("folds %s", (_name, source, expected) => {
    expect(check(source)).toEqual([expected]);
  });

  it("reports the assignment with its literal, items and folded append range", () => {
    const source = "a = [0]\na.append(1)\na.append(2)\n";
    expect(listCreationFindings(stateOf(source))).toEqual([
      {
        from: 0,
        to: 7,
        literalFrom: 4,
        literalTo: 7,
        target: "a",
        items: ["0", "1", "2"],
        end: source.indexOf("a.append(2)") + "a.append(2)".length,
        replacement: "a = [0, 1, 2]",
      },
    ]);
  });

  it("stops at a statement that is not an append", () => {
    expect(check("a = []\na.append(1)\nb = 2\na.append(3)\n")).toEqual(["a = [] -> a = [1]"]);
    expect(check("a = []\nprint(a)\na.append(1)\n")).toEqual([]);
  });

  it("stops at an append to another variable", () => {
    expect(check("a = []\nb.append(1)\n")).toEqual([]);
    expect(check("a = []\nb.append(1)\na.append(2)\n")).toEqual([]);
    expect(check("a = []\na.append(1)\nb.append(2)\na.append(3)\n")).toEqual(["a = [] -> a = [1]"]);
  });

  it("stops at a method other than append", () => {
    expect(check("a = []\na.extend([1])\n")).toEqual([]);
    expect(check("a = []\na.extend([1])\na.append(2)\n")).toEqual([]);
    expect(check("a = []\na.append(1)\na.insert(0, 2)\n")).toEqual(["a = [] -> a = [1]"]);
  });

  it("stops before appending the name to itself", () => {
    expect(check("a = []\na.append(a)\n")).toEqual([]);
    expect(check("a = []\na.append(1)\na.append(a)\na.append(2)\n")).toEqual(["a = [] -> a = [1]"]);
  });

  it.each([
    ["two arguments", "a = []\na.append(1, 2)\n"],
    ["a keyword argument", "a = []\na.append(x=1)\n"],
    ["starred arguments", "a = []\na.append(*xs)\n"],
    ["double-starred arguments", "a = []\na.append(**kw)\n"],
    ["no arguments", "a = []\na.append()\n"],
    ["a generator argument", "a = []\na.append(x for x in xs)\n"],
  ])("stops at an append with %s", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("keeps the appends before an unusual one", () => {
    expect(check("a = []\na.append(1)\na.append(x=2)\na.append(3)\n")).toEqual(["a = [] -> a = [1]"]);
  });

  it("stops at a comment inside the literal, call or between statements", () => {
    expect(check("a = [1,  # c\n    2]\na.append(3)\n")).toEqual([]);
    expect(check("a = [f(1  # c\n)]\na.append(2)\n")).toEqual([]);
    expect(check("a = []\n# c\na.append(1)\n")).toEqual([]);
    expect(check("a = []  # c\na.append(1)\n")).toEqual([]);
    expect(check("a = []\na.append(1  # c\n)\na.append(2)\n")).toEqual([]);
    expect(check("a = []\na.append(1)\na.append(2  # c\n)\na.append(3)\n")).toEqual(["a = [] -> a = [1]"]);
  });

  it("stops at a trailing comment on an append line", () => {
    expect(check("a = []\na.append(1)  # c\na.append(2)\n")).toEqual(["a = [] -> a = [1]"]);
  });

  it.each([
    ["a chained assignment", "a = b = []\na.append(1)\n"],
    ["a tuple target", "a, b = []\na.append(1)\n"],
    ["an annotated assignment", "a: list = []\na.append(1)\n"],
    ["an attribute target", "self.a = []\nself.a.append(1)\n"],
    ["a subscript target", "a[0] = []\na[0].append(1)\n"],
    ["a constructor call", "a = list()\na.append(1)\n"],
    ["a tuple instead of a list", "a = ()\na.append(1)\n"],
    ["a parenthesized list", "a = ([])\na.append(1)\n"],
    ["semicolon-separated statements", "a = []; a.append(1)\n"],
    ["an appended tuple expression", "a = []\na.append(1), a.append(2)\n"],
  ])("skips %s", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("does not fold appends in a nested or other block", () => {
    expect(check("a = []\nif x:\n    a.append(1)\n")).toEqual([]);
    expect(check("if x:\n    a = []\na.append(1)\n")).toEqual([]);
    expect(check("if x:\n    a = []\n    a.append(1)\n")).toEqual(["a = [] -> a = [1]"]);
    expect(check("a = []\na.append(1)\nif x:\n    a.append(2)\n")).toEqual(["a = [] -> a = [1]"]);
  });

  it("skips incomplete statements", () => {
    expect(check("a = [\na.append(1)\n")).toEqual([]);
    expect(check("a = []\na.append(\n")).toEqual([]);
  });

  it("stops at an error nested inside a literal element", () => {
    expect(check("a = [f(1 2)]\na.append(3)\n")).toEqual([]);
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
        EditorState.create({ doc, extensions: [python, pythonListCreationExtension(ctx), ...extra] }),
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
    setFileDiagnostics(PATH, PYTHON_LIST_CREATION_PRODUCER, []);
    setFileDiagnostics(PATH, "Python", []);
    useProject.setState({ project: null, settings: null });
  });

  it("reports a multi-step initialization and rewrites it from the quick fix", async () => {
    const view = mount("a = []\na.append(1)\na.append(2)\n");
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 6 } },
        severity: "info",
        message: "Multi-step list initialization can be replaced with a list literal",
        source: "Python",
        code: ID,
      },
    ]);
    view.dispatch({ selection: { anchor: 2 } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Replace with a list literal"]);
    const fixes = contributedQuickFixes(view, 0, 6);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: "python.listCreation:0:6",
      label: "Replace with a list literal",
      quickFix: true,
    });
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("a = [1, 2]\n");
    expect(view.state.selection.main.head).toBe("a = [1, 2]".length);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const view = mount("a = []\na.append(1)\n");
    await wait(50);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    setInspections({});
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(contributedQuickFixes(view, 0, 6)).toHaveLength(1);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 0, 6)).toEqual([]);
  });

  it("drops initializations covered by a # noinspection comment", async () => {
    facts = {
      classes: [],
      shadowings: [],
      // Up to the end of `a.append(1)`; a range ending at the start of line 3 would still cover its first column.
      suppressions: [{ ids: ["PyListCreation"], range: { start: { line: 0, col: 0 }, end: { line: 2, col: 11 } } }],
    };
    mount("# noinspection PyListCreation\na = []\na.append(1)\nb = []\nb.append(2)\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 3, col: 0 }, end: { line: 3, col: 6 } }, code: ID },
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
    const view = mount("a = []\na.append(1)\n");
    await reported(2);
    expect(
      diagnosticsFor(PATH)
        .map((d) => d.message)
        .sort(),
    ).toEqual(["Multi-step list initialization can be replaced with a list literal", "Other problem"].sort());
    views.splice(views.indexOf(view), 1);
    view.destroy();
    expect(diagnosticsFor(PATH).map((d) => d.message)).toEqual(["Other problem"]);
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount("a = []\na.append(1)\n");
    await reported();
    const [stale] = contributedQuickFixes(view, 0, 6);
    expect(stale).toMatchObject({ label: "Replace with a list literal", quickFix: true });
    view.dispatch({ changes: { from: 4, to: 6, insert: "[0]" } });
    expect(contributedQuickFixes(view, 0, 6)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe("a = [0]\na.append(1)\n");
    await vi.waitFor(
      () => expect(contributedQuickFixes(view, 0, 7).map((f) => f.label)).toEqual(["Replace with a list literal"]),
      { timeout: 2000 },
    );
    const [fresh] = contributedQuickFixes(view, 0, 7);
    await fresh!.run();
    expect(view.state.doc.toString()).toBe("a = [0, 1]\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("does not offer fixes in a read-only editor", async () => {
    const view = mount("a = []\na.append(1)\n", [EditorState.readOnly.of(true)]);
    await reported();
    expect(contributedQuickFixes(view, 0, 6)).toEqual([]);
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
    expect(pythonListCreationExtension(ctx())).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "typescript" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(pythonListCreationExtension(ctx(patch))).toEqual([]);
  });
});

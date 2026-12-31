import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { PYTHON_DICT_CREATION_INSPECTION as ID, PYTHON_DICT_CREATION_PRODUCER } from "@/platform/inspections";
import type { Diagnostic, PythonFacts, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { dictCreationFindings, pythonDictCreationExtension } from "./pythonDictCreation";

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

/** The replacement text of each finding, in source order. */
function check(source: string): string[] {
  return dictCreationFindings(stateOf(source)).map(({ replacement }) => replacement);
}

describe("dictionary creation", () => {
  it.each([
    ["an empty literal and one assignment", "d = {}\nd['a'] = 1\n", "d = {'a': 1}"],
    [
      "an empty literal and several assignments",
      "d = {}\nd['a'] = 1\nd['b'] = x + 1\nd['c'] = f(y)\n",
      "d = {'a': 1, 'b': x + 1, 'c': f(y)}",
    ],
    ["a non-empty literal and an assignment", "d = {'a': 1}\nd['b'] = 2\n", "d = {'a': 1, 'b': 2}"],
    [
      "several existing entries and assignments",
      "d = {'a': 1, 'b': 2}\nd['c'] = 3\nd['d'] = 4\n",
      "d = {'a': 1, 'b': 2, 'c': 3, 'd': 4}",
    ],
    ["a literal with inner spaces", "d = { 'a': 1 }\nd['b'] = 2\n", "d = { 'a': 1, 'b': 2 }"],
    [
      "literal keys of every kind",
      "d = {}\nd[1] = 'a'\nd[True] = 2\nd[None] = False\n",
      "d = {1: 'a', True: 2, None: False}",
    ],
    ["a string key containing a hash", 'd = {}\nd["#"] = 1\n', 'd = {"#": 1}'],
    ["a value with inner spaces", "d = {}\nd['a'] = f( 1 )\n", "d = {'a': f( 1 )}"],
    ["a list value", "d = {}\nd['a'] = []\n", "d = {'a': []}"],
    ["a lambda value", "d = {}\nd['a'] = lambda: 1\n", "d = {'a': lambda: 1}"],
    ["a multi-line value", "d = {}\nd['a'] = (1 +\n 2)\n", "d = {'a': (1 +\n 2)}"],
    ["a blank line between the statements", "d = {}\n\nd['a'] = 1\n", "d = {'a': 1}"],
    ["an initialization at the end of the document", "d = {}\nd['a'] = 1", "d = {'a': 1}"],
    ["an initialization inside a function body", "def f():\n    d = {}\n    d['a'] = 1\n", "d = {'a': 1}"],
    ["an initialization inside an if body", "if x:\n    d = {}\n    d['a'] = 1\n", "d = {'a': 1}"],
  ])("folds %s", (_name, source, expected) => {
    expect(check(source)).toEqual([expected]);
  });

  it("reports two initializations in one document separately", () => {
    expect(check("d = {}\nd['a'] = 1\ne = {}\ne['b'] = 2\n")).toEqual(["d = {'a': 1}", "e = {'b': 2}"]);
  });

  it("reports the target, merged range and replacement", () => {
    const source = "d = {}\nd['a'] = 1\nd['b'] = 2\n";
    expect(dictCreationFindings(stateOf(source))).toEqual([
      {
        from: 0,
        to: source.indexOf("d['b'] = 2") + "d['b'] = 2".length,
        target: "d",
        replacement: "d = {'a': 1, 'b': 2}",
      },
    ]);
  });

  it("stops at a statement that is not a subscript assignment", () => {
    expect(check("d = {}\nd['a'] = 1\nprint(d)\nd['b'] = 2\n")).toEqual(["d = {'a': 1}"]);
    expect(check("d = {}\nprint(d)\nd['a'] = 1\n")).toEqual([]);
    expect(check("d = {}\nd['a'] = 1\nd['b'] += 2\nd['c'] = 3\n")).toEqual(["d = {'a': 1}"]);
  });

  it("stops at an assignment to another variable or target", () => {
    expect(check("d = {}\ne['a'] = 1\n")).toEqual([]);
    expect(check("d = {}\nd['a'] = 1\ne['b'] = 2\nd['c'] = 3\n")).toEqual(["d = {'a': 1}"]);
    expect(check("d = {}\nd.a = 1\n")).toEqual([]);
    expect(check("d = {}\nd['a']['b'] = 1\n")).toEqual([]);
  });

  it("stops at a key that is not a literal", () => {
    expect(check("d = {}\nd[k] = 1\n")).toEqual([]);
    expect(check("d = {}\nd[obj.attr] = 1\n")).toEqual([]);
    expect(check("d = {}\nd[f(k)] = 1\n")).toEqual([]);
    expect(check("d = {}\nd[f'{k}'] = 1\n")).toEqual([]);
    expect(check("d = {}\nd[('a')] = 1\n")).toEqual([]);
    expect(check("d = {}\nd[1:2] = 3\n")).toEqual([]);
    expect(check("d = {}\nd['a', 'b'] = 1\n")).toEqual([]);
    expect(check("d = {}\nd['a'] = 1\nd[k] = 2\nd['c'] = 3\n")).toEqual(["d = {'a': 1}"]);
  });

  it("stops before assigning the dictionary to itself or a value that reads it", () => {
    expect(check("d = {}\nd['a'] = d\n")).toEqual([]);
    expect(check("d = {}\nd['a'] = f(d)\n")).toEqual([]);
    expect(check("d = {}\nd['a'] = d['b']\n")).toEqual([]);
    expect(check("d = {}\nd['a'] = 1\nd['b'] = d\nd['c'] = 2\n")).toEqual(["d = {'a': 1}"]);
  });

  it("stops at a literal that cannot be joined", () => {
    expect(check("d = {'a': 1,}\nd['b'] = 2\n")).toEqual([]);
    expect(check("d = {\n}\nd['a'] = 1\n")).toEqual([]);
    expect(check("d = {\n    'a': 1,\n}\nd['b'] = 2\n")).toEqual([]);
    expect(check("d = {'a': 1,\n     'b': 2}\nd['c'] = 3\n")).toEqual([]);
    expect(check("d = {'a': 1, **other}\nd['b'] = 2\n")).toEqual([]);
    expect(check("d = {**other}\nd['b'] = 2\n")).toEqual([]);
  });

  it("stops at a comment inside the literal or between statements", () => {
    expect(check("d = {'a': 1,  # c\n     'b': 2}\nd['c'] = 3\n")).toEqual([]);
    expect(check("d = {'a': f(1  # c\n)}\nd['b'] = 2\n")).toEqual([]);
    expect(check("d = {}\n# c\nd['a'] = 1\n")).toEqual([]);
    expect(check("d = {}  # c\nd['a'] = 1\n")).toEqual([]);
  });

  it("stops at a trailing comment on an assignment line", () => {
    expect(check("d = {}\nd['a'] = 1  # c\nd['b'] = 2\n")).toEqual(["d = {'a': 1}"]);
    expect(check("d = {}\nd['a'] = 1  # c\n")).toEqual(["d = {'a': 1}"]);
  });

  it.each([
    ["a chained assignment", "d = e = {}\nd['a'] = 1\n"],
    ["a tuple target", "d, e = {}\nd['a'] = 1\n"],
    ["an annotated assignment", "d: dict = {}\nd['a'] = 1\n"],
    ["a constructor call", "d = dict()\nd['a'] = 1\n"],
    ["a tuple instead of a dictionary", "d = ()\nd['a'] = 1\n"],
    ["a parenthesized dictionary", "d = ({})\nd['a'] = 1\n"],
    ["a dictionary comprehension", "d = {k: v for k, v in xs}\nd['a'] = 1\n"],
    ["semicolon-separated statements", "d = {}; d['a'] = 1\n"],
    ["semicolon-separated subscript assignments", "d = {}\nd['a'] = 1; d['b'] = 2\n"],
    ["a tuple value", "d = {}\nd['a'] = 1, 2\n"],
    ["a one-element tuple value", "d = {}\nd['a'] = 1,\n"],
    ["an augmented assignment", "d = {}\nd['a'] += 1\n"],
    ["a bare yield value", "d = {}\nd['a'] = yield 1\n"],
  ])("skips %s", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("does not merge assignments in a nested or other block", () => {
    expect(check("d = {}\nif x:\n    d['a'] = 1\n")).toEqual([]);
    expect(check("if x:\n    d = {}\nd['a'] = 1\n")).toEqual([]);
    expect(check("if x:\n    d = {}\n    d['a'] = 1\n")).toEqual(["d = {'a': 1}"]);
    expect(check("d = {}\nd['a'] = 1\nif x:\n    d['b'] = 2\n")).toEqual(["d = {'a': 1}"]);
  });

  it("skips incomplete statements", () => {
    expect(check("d = {\nd['a'] = 1\n")).toEqual([]);
    expect(check("d = {}\nd['a'] = \n")).toEqual([]);
    expect(check("d = {}\nd['a'\n")).toEqual([]);
    expect(check("d = {}\nd['a'] = 1 + \n")).toEqual([]);
  });

  it("stops at an error nested inside a literal entry", () => {
    expect(check("d = {'a': f(1 2)}\nd['b'] = 2\n")).toEqual([]);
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
        EditorState.create({ doc, extensions: [python, pythonDictCreationExtension(ctx), ...extra] }),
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
    setFileDiagnostics(PATH, PYTHON_DICT_CREATION_PRODUCER, []);
    setFileDiagnostics(PATH, "Python", []);
    useProject.setState({ project: null, settings: null });
  });

  it("reports a multi-step initialization and rewrites it from the quick fix", async () => {
    const view = mount("d = {}\nd['a'] = 1\nd['b'] = 2\n");
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 0 }, end: { line: 2, col: 10 } },
        severity: "info",
        message: "This dictionary creation could be rewritten as a dictionary literal",
        source: "Python",
        code: ID,
      },
    ]);
    view.dispatch({ selection: { anchor: 2 } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Replace dictionary creation"]);
    const fixes = contributedQuickFixes(view, 0, 28);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: "python.dictCreation:0:28",
      label: "Replace dictionary creation",
      quickFix: true,
    });
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("d = {'a': 1, 'b': 2}\n");
    expect(view.state.selection.main.head).toBe("d = {'a': 1, 'b': 2}".length);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const view = mount("d = {}\nd['a'] = 1\n");
    await wait(50);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    setInspections({});
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(contributedQuickFixes(view, 0, 17)).toHaveLength(1);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 0, 17)).toEqual([]);
  });

  it("drops initializations covered by a # noinspection comment", async () => {
    facts = {
      classes: [],
      shadowings: [],
      // Up to the end of `d['a'] = 1`; a range ending at the start of line 3 would still cover its first column.
      suppressions: [{ ids: ["PyDictCreation"], range: { start: { line: 0, col: 0 }, end: { line: 2, col: 10 } } }],
    };
    mount("# noinspection PyDictCreation\nd = {}\nd['a'] = 1\nb = {}\nb['x'] = 2\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 3, col: 0 }, end: { line: 4, col: 10 } }, code: ID },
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
    const view = mount("d = {}\nd['a'] = 1\n");
    await reported(2);
    expect(
      diagnosticsFor(PATH)
        .map((d) => d.message)
        .sort(),
    ).toEqual(["Other problem", "This dictionary creation could be rewritten as a dictionary literal"].sort());
    views.splice(views.indexOf(view), 1);
    view.destroy();
    expect(diagnosticsFor(PATH).map((d) => d.message)).toEqual(["Other problem"]);
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount("d = {}\nd['a'] = 1\n");
    await reported();
    const [stale] = contributedQuickFixes(view, 0, 17);
    expect(stale).toMatchObject({ label: "Replace dictionary creation", quickFix: true });
    view.dispatch({ changes: { from: 4, to: 6, insert: "{'z': 0}" } });
    expect(contributedQuickFixes(view, 0, 17)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe("d = {'z': 0}\nd['a'] = 1\n");
    await vi.waitFor(
      () => expect(contributedQuickFixes(view, 0, 23).map((f) => f.label)).toEqual(["Replace dictionary creation"]),
      { timeout: 2000 },
    );
    const [fresh] = contributedQuickFixes(view, 0, 23);
    await fresh!.run();
    expect(view.state.doc.toString()).toBe("d = {'z': 0, 'a': 1}\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("does not offer fixes in a read-only editor", async () => {
    const view = mount("d = {}\nd['a'] = 1\n", [EditorState.readOnly.of(true)]);
    await reported();
    expect(contributedQuickFixes(view, 0, 17)).toEqual([]);
    view.dispatch({ selection: { anchor: 2 } });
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
    expect(pythonDictCreationExtension(ctx())).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "typescript" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(pythonDictCreationExtension(ctx(patch))).toEqual([]);
  });
});

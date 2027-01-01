import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics, subscribeDiagnostics } from "@/editor/lsp/diagnostics";
import {
  PYTHON_COMPARISON_WITH_NONE_INSPECTION,
  PYTHON_COMPARISON_WITH_NONE_PRODUCER,
  PYTHON_DIVISION_BY_ZERO_INSPECTION,
  PYTHON_DIVISION_BY_ZERO_PRODUCER,
  PYTHON_LOOP_TARGET_PRODUCER,
  PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_PRODUCER,
  PYTHON_UNNECESSARY_BACKSLASH_PRODUCER,
} from "@/platform/inspections";
import type { PythonFacts, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { pythonComparisonWithNoneInspection } from "./pythonComparisonWithNone";
import { pythonDivisionByZeroInspection } from "./pythonDivisionByZero";
import { pythonLoopTargetInspection } from "./pythonLoopTargetInspection";
import { pythonMethodFirstArgAssignmentInspection } from "./pythonMethodFirstArgAssignment";
import { pythonSyntaxExtensions, type PythonSyntaxInspection } from "./pythonSyntaxRunner";
import { pythonUnnecessaryBackslashInspection } from "./pythonUnnecessaryBackslash";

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

const ctx: EditorDocContext = {
  doc: DOC,
  path: PATH,
  language: "python",
  uiMode: "Python",
  readOnly: false,
  virtual: false,
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const reported = (count = 1) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout: 3000 });

describe("the shared Python syntax inspection runner", () => {
  let facts: PythonFacts = { classes: [], suppressions: [], shadowings: [] };
  const views: EditorView[] = [];
  const unsubscribes: (() => void)[] = [];

  const setInspections = (overrides: Record<string, unknown>) => {
    const inspections = { profile: "default", default: overrides, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
  };

  const mount = (doc: string, inspections: readonly PythonSyntaxInspection[]) => {
    const view = new EditorView({
      state: completedSyntaxState(
        EditorState.create({ doc, extensions: [python, pythonSyntaxExtensions(ctx, inspections)] }),
      ),
    });
    views.push(view);
    return view;
  };

  beforeEach(() => {
    facts = { classes: [], suppressions: [], shadowings: [] };
    docPythonFacts.mockReset().mockImplementation(async () => ({ status: "ok" as const, data: facts }));
    useProject.setState({ project: null, settings: null });
  });

  afterEach(() => {
    for (const off of unsubscribes.splice(0)) off();
    for (const view of views.splice(0)) view.destroy();
    for (const producer of [
      PYTHON_COMPARISON_WITH_NONE_PRODUCER,
      PYTHON_DIVISION_BY_ZERO_PRODUCER,
      PYTHON_LOOP_TARGET_PRODUCER,
      PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_PRODUCER,
      PYTHON_UNNECESSARY_BACKSLASH_PRODUCER,
    ])
      setFileDiagnostics(PATH, producer, []);
    setFileDiagnostics(PATH, "Python", []);
    useProject.setState({ project: null, settings: null });
  });

  it("publishes all enabled inspections from one pass with one listener notification", async () => {
    const listener = vi.fn();
    unsubscribes.push(subscribeDiagnostics(PATH, listener));
    const view = mount("x == None\n1 / 0\n", [pythonComparisonWithNoneInspection, pythonDivisionByZeroInspection]);
    await reported(2);
    expect(
      diagnosticsFor(PATH)
        .map((d) => d.code)
        .sort(),
    ).toEqual([PYTHON_COMPARISON_WITH_NONE_INSPECTION, PYTHON_DIVISION_BY_ZERO_INSPECTION].sort());
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(undefined);
    expect(docPythonFacts).toHaveBeenCalledTimes(1);
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(contributedQuickFixes(view, 0, 9).map((fix) => fix.label)).toEqual(["Replace equality"]);
  });

  it("publishes nothing while disabled and clears the previous list when turned off", async () => {
    const listener = vi.fn();
    unsubscribes.push(subscribeDiagnostics(PATH, listener));
    setInspections({ [PYTHON_COMPARISON_WITH_NONE_INSPECTION]: { enabled: false } });
    mount("x == None\n", [pythonComparisonWithNoneInspection]);
    await wait(50);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(listener).not.toHaveBeenCalled();

    setInspections({});
    await reported();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(docPythonFacts).toHaveBeenCalledTimes(1);

    setInspections({ [PYTHON_COMPARISON_WITH_NONE_INSPECTION]: { enabled: false } });
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(docPythonFacts).toHaveBeenCalledTimes(1);
  });

  it("applies suppression and profile overrides in the same shared pass", async () => {
    facts = {
      classes: [],
      shadowings: [],
      suppressions: [
        { ids: ["PyComparisonWithNone"], range: { start: { line: 0, col: 0 }, end: { line: 1, col: 0 } } },
      ],
    };
    setInspections({ [PYTHON_DIVISION_BY_ZERO_INSPECTION]: { severity: "error" } });
    mount("x == None\n1 / 0\n", [pythonComparisonWithNoneInspection, pythonDivisionByZeroInspection]);
    await vi.waitFor(
      () =>
        expect(diagnosticsFor(PATH)).toMatchObject([{ code: PYTHON_DIVISION_BY_ZERO_INSPECTION, severity: "error" }]),
      { timeout: 3000 },
    );
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(docPythonFacts).toHaveBeenCalledTimes(1);
  });

  it("skips the four size-guarded inspections on large documents while the others run", async () => {
    const source =
      [
        "if x == None:",
        "    pass",
        "x = 1 / 0",
        "for a in b:",
        "    for a in c:",
        "        pass",
        "class A:",
        "    def f(self):",
        "        self = 1",
        "x = [1, \\",
        "    2]",
        "",
      ].join("\n") + " ".repeat(200_000);
    expect(source.length).toBeGreaterThan(200_000);
    mount(source, [
      pythonComparisonWithNoneInspection,
      pythonDivisionByZeroInspection,
      pythonLoopTargetInspection,
      pythonMethodFirstArgAssignmentInspection,
      pythonUnnecessaryBackslashInspection,
    ]);
    await vi.waitFor(
      () => expect(diagnosticsFor(PATH).map((d) => d.code)).toEqual([PYTHON_COMPARISON_WITH_NONE_INSPECTION]),
      { timeout: 5000 },
    );
    expect(docPythonFacts).toHaveBeenCalledTimes(1);
  });

  it("restarts the debounce timer on a second edit so only one pass runs", async () => {
    const view = mount("x == None\n", [pythonComparisonWithNoneInspection]);
    await reported();
    docPythonFacts.mockClear();
    view.dispatch({ changes: { from: view.state.doc.length, insert: "y == None\n" } });
    await wait(200);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "z == None\n" } });
    await wait(220);
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(docPythonFacts).not.toHaveBeenCalled();
    await reported(3);
    expect(docPythonFacts).toHaveBeenCalledTimes(1);
  });
});

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, rangeToOffsets, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics, subscribeDiagnostics } from "@/editor/lsp/diagnostics";
import { PYTHON_SHADOWING_NAMES_INSPECTION, PYTHON_SHADOWING_NAMES_PRODUCER } from "@/platform/inspections";
import { emitLocalIdeEvent, type PythonFacts, type PythonShadowing, type Range } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { pythonShadowingExtension } from "./pythonShadowing";

const mocks = vi.hoisted(() => ({
  docPythonFacts: vi.fn<(doc: number) => Promise<unknown>>(),
  startRename: vi.fn<(view: unknown) => Promise<void>>(),
  pythonFactsOf: vi.fn(),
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
vi.mock("./pythonFacts", async (orig) => {
  const real = await orig<typeof import("./pythonFacts")>();
  return {
    ...real,
    pythonFactsOf: (...args: Parameters<typeof real.pythonFactsOf>) => {
      mocks.pythonFactsOf(...args);
      return real.pythonFactsOf(...args);
    },
  };
});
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

const PATH = "/p/a.py";
const SRC = [
  "value = 1",
  "",
  "def first():",
  "    value = 2",
  "    other = 3",
  "",
  "def second():",
  "    other = 4",
].join("\n");

const range = (sl: number, sc: number, el: number, ec: number): Range => ({
  start: { line: sl, col: sc },
  end: { line: el, col: ec },
});

const SHADOWINGS: PythonShadowing[] = [
  { name: "value", selection: range(3, 4, 3, 9), statement: range(3, 4, 3, 13) },
  { name: "other", selection: range(4, 4, 4, 9), statement: range(4, 4, 4, 13) },
  { name: "other", selection: range(7, 4, 7, 9), statement: range(7, 4, 7, 13) },
];

const factsOf = (shadowings: PythonShadowing[], suppressions: PythonFacts["suppressions"] = []): PythonFacts => ({
  classes: [],
  suppressions,
  shadowings,
});

const views: EditorView[] = [];

function mount(doc: string, patch: Partial<EditorDocContext> = {}) {
  const ctx: EditorDocContext = { doc: 1, path: PATH, language: "python", uiMode: null, readOnly: false, ...patch };
  const view = new EditorView({ state: EditorState.create({ doc, extensions: [pythonShadowingExtension(ctx)] }) });
  views.push(view);
  return view;
}

beforeEach(() => {
  mocks.docPythonFacts.mockReset();
  mocks.startRename.mockReset();
  mocks.startRename.mockResolvedValue(undefined);
  mocks.pythonFactsOf.mockReset();
  useProject.setState({ settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  setFileDiagnostics(PATH, PYTHON_SHADOWING_NAMES_PRODUCER, []);
  useProject.setState({ settings: null });
  mocks.docPythonFacts.mockReset();
  mocks.startRename.mockReset();
  mocks.pythonFactsOf.mockReset();
});

it("reports every shadowing as a weak warning in source order", async () => {
  mocks.docPythonFacts.mockResolvedValue(factsOf(SHADOWINGS));
  mount(SRC);
  await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(3));
  expect(diagnosticsFor(PATH)).toEqual([
    {
      range: SHADOWINGS[0]!.selection,
      severity: "info",
      message: "Shadows name 'value' from outer scope",
      source: "Python",
      code: PYTHON_SHADOWING_NAMES_INSPECTION,
    },
    {
      range: SHADOWINGS[1]!.selection,
      severity: "info",
      message: "Shadows name 'other' from outer scope",
      source: "Python",
      code: PYTHON_SHADOWING_NAMES_INSPECTION,
    },
    {
      range: SHADOWINGS[2]!.selection,
      severity: "info",
      message: "Shadows name 'other' from outer scope",
      source: "Python",
      code: PYTHON_SHADOWING_NAMES_INSPECTION,
    },
  ]);
});

it("drops shadowings covered by a PyShadowingNames noinspection comment", async () => {
  mocks.docPythonFacts.mockResolvedValue(
    factsOf(SHADOWINGS, [{ ids: ["PyShadowingNames"], range: range(2, 0, 4, 14) }]),
  );
  mount(SRC);
  await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));
  expect(diagnosticsFor(PATH)).toMatchObject([
    {
      range: SHADOWINGS[2]!.selection,
      message: "Shadows name 'other' from outer scope",
    },
  ]);
});

it("applies the severity of the inspection profile", async () => {
  const inspections = {
    profile: "default",
    default: { [PYTHON_SHADOWING_NAMES_INSPECTION]: { severity: "warning" } },
    project: {},
    ideProfiles: {},
    projectProfiles: {},
  };
  useProject.setState({ settings: { inspections } as never });
  mocks.docPythonFacts.mockResolvedValue(factsOf([SHADOWINGS[0]!]));
  mount(SRC);
  await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));
  expect(diagnosticsFor(PATH)[0]).toMatchObject({ severity: "warning", code: PYTHON_SHADOWING_NAMES_INSPECTION });
});

it("reports nothing while the inspection is disabled, then runs when it is enabled", async () => {
  const inspections = {
    profile: "default",
    default: { [PYTHON_SHADOWING_NAMES_INSPECTION]: { enabled: false } },
    project: {},
    ideProfiles: {},
    projectProfiles: {},
  };
  useProject.setState({ settings: { inspections } as never });
  mocks.docPythonFacts.mockResolvedValue(factsOf(SHADOWINGS));
  mount(SRC);
  await new Promise((resolve) => setTimeout(resolve, 550));
  expect(diagnosticsFor(PATH)).toEqual([]);
  expect(mocks.docPythonFacts).not.toHaveBeenCalled();
  useProject.setState({ settings: null });
  await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(3));
  expect(mocks.docPythonFacts).toHaveBeenCalledTimes(1);
});

it("does not re-run for filesystem changes", async () => {
  mocks.docPythonFacts.mockResolvedValue(factsOf(SHADOWINGS));
  mount(SRC);
  await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(3));
  expect(mocks.pythonFactsOf).toHaveBeenCalledTimes(1);
  emitLocalIdeEvent({ type: "fsChanged", created: ["/p/new.py"], modified: ["/p/other.py", PATH], removed: [] });
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(mocks.pythonFactsOf).toHaveBeenCalledTimes(1);
});

it("does not republish identical diagnostics when an unrelated profile setting changes", async () => {
  mocks.docPythonFacts.mockResolvedValue(factsOf(SHADOWINGS));
  mount(SRC);
  await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(3));
  let publications = 0;
  const off = subscribeDiagnostics(PATH, () => {
    publications++;
  });
  try {
    useProject.setState({
      settings: {
        inspections: {
          profile: "default",
          default: { [PYTHON_SHADOWING_NAMES_INSPECTION]: { severity: "weakWarning" } },
          project: {},
          ideProfiles: {},
          projectProfiles: {},
        },
      } as never,
    });
    await vi.waitFor(() => expect(mocks.pythonFactsOf).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect(publications).toBe(0);
    useProject.setState({
      settings: {
        inspections: {
          profile: "default",
          default: { [PYTHON_SHADOWING_NAMES_INSPECTION]: { severity: "warning" } },
          project: {},
          ideProfiles: {},
          projectProfiles: {},
        },
      } as never,
    });
    await vi.waitFor(() => expect(publications).toBe(1), { timeout: 3000 });
    expect(diagnosticsFor(PATH)[0]).toMatchObject({ severity: "warning" });
  } finally {
    off();
  }
});

it("offers Rename on a reported shadowing and starts it at the identifier", async () => {
  mocks.docPythonFacts.mockResolvedValue(factsOf(SHADOWINGS));
  const view = mount(SRC);
  await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(3));
  const { from, to } = rangeToOffsets(view.state.doc, SHADOWINGS[0]!.selection);
  const fixes = contributedQuickFixes(view, from, to);
  expect(fixes).toHaveLength(1);
  expect(fixes[0]).toMatchObject({ id: "python.shadowing.rename", label: "Rename element", quickFix: true });
  view.dispatch({ selection: { anchor: from } });
  expect(contributedIntentions(view).map((i) => i.id)).toEqual(["python.shadowing.rename"]);
  await fixes[0]!.run();
  expect(mocks.startRename).toHaveBeenCalledTimes(1);
  expect(mocks.startRename.mock.calls[0]![0]).toBe(view);
  expect(view.state.selection.main.head).toBe(from);
  expect(view.state.selection.main.anchor).toBe(to);
  // Facts from before an edit are stale: no fix until the next run.
  view.dispatch({ changes: { from: 0, insert: "# changed\n" } });
  expect(contributedQuickFixes(view, from, to)).toEqual([]);
});

it("installs only for writable Python documents", () => {
  const ctx: EditorDocContext = { doc: 1, path: PATH, language: "python", uiMode: null, readOnly: false };
  expect(pythonShadowingExtension({ ...ctx, language: "typescript" })).toEqual([]);
  expect(pythonShadowingExtension({ ...ctx, virtual: true })).toEqual([]);
  expect(pythonShadowingExtension({ ...ctx, readOnly: true })).toEqual([]);
  expect(pythonShadowingExtension({ ...ctx, doc: -1 })).toEqual([]);
  expect(pythonShadowingExtension(ctx)).not.toEqual([]);
});

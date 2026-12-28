import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { PYTHON_OVERRIDE_INSPECTION } from "@/platform/inspections";
import type { ClassInheritance, OutlineItem, PythonFacts, Range } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { pythonInheritanceExtension } from "./inheritanceInspections";

const mocks = vi.hoisted(() => ({
  docOutline: vi.fn<(doc: number) => Promise<unknown>>(),
  docPythonFacts: vi.fn<(doc: number) => Promise<unknown>>(),
  docPythonFactsAt: vi.fn<(path: string) => Promise<unknown>>(),
  docPythonOutlineAt: vi.fn<(path: string) => Promise<unknown>>(),
  docOpen: vi.fn<(path: string) => Promise<unknown>>(),
  docClose: vi.fn<(doc: number) => Promise<unknown>>(),
  graph: [
    { path: "/p/a.py", line: 0, col: 6, name: "Child", bases: ["Base"] },
    { path: "/p/base.py", line: 0, col: 6, name: "Base", bases: [] },
  ] as ClassInheritance[],
}));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      docOutline: (doc: number) => mocks.docOutline(doc),
      docPythonFacts: (doc: number) => mocks.docPythonFacts(doc),
      docPythonFactsAt: (path: string) => mocks.docPythonFactsAt(path),
      docPythonOutlineAt: (path: string) => mocks.docPythonOutlineAt(path),
      docOpen: (path: string) => mocks.docOpen(path),
      docClose: (doc: number) => mocks.docClose(doc),
    },
  };
});
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ listen: async () => () => {} }),
}));
vi.mock("@/editor/lsp/lsp", async () => {
  const { Facet } = await import("@codemirror/state");
  return {
    lspRequest: (run: () => Promise<unknown>) => run(),
    lspDoc: Facet.define(),
  };
});
// The project index reads the graph without touching files: `Base` is unique in the project.
vi.mock("@/editor/navigation/inheritanceGraph", async (orig) => {
  const real = await orig<typeof import("@/editor/navigation/inheritanceGraph")>();
  const index = real.inheritanceIndex(mocks.graph, { readFiles: async () => new Map() });
  const project = { classes: mocks.graph, index, subclasses: index.subclasses };
  return { ...real, projectPythonIndex: async () => project };
});

const PATH = "/p/a.py";
const DOC = 7;
const BASE_PATH = "/p/base.py";
const SRC = ["class Child(Base):", "    @override", "    def run(self):", "        pass"].join("\n");

const range = (sl: number, sc: number, el: number, ec: number): Range => ({
  start: { line: sl, col: sc },
  end: { line: el, col: ec },
});

const CHILD_FACTS: PythonFacts = {
  classes: [
    {
      name: "Child",
      selection: range(0, 6, 0, 11),
      definitionLine: 0,
      bases: ["Base"],
      methods: [
        {
          name: "run",
          selection: range(2, 8, 2, 11),
          definitionLine: 1,
          params: ["self"],
          abstractMethod: false,
          overrideDecorated: true,
          body: { kind: "empty" },
          unusedReceiver: null,
        },
      ],
      attributes: [],
    },
  ],
  suppressions: [],
  shadowings: [],
};

const CHILD_OUTLINE: OutlineItem[] = [
  {
    name: "Child",
    detail: null,
    kind: "class",
    range: range(0, 0, 3, 12),
    selection_range: range(0, 6, 0, 11),
    children: [
      {
        name: "run",
        detail: null,
        kind: "method",
        range: range(1, 4, 3, 12),
        selection_range: range(2, 8, 2, 11),
        children: [],
      },
    ],
  },
];

const BASE_FACTS: PythonFacts = {
  classes: [
    {
      name: "Base",
      selection: range(0, 6, 0, 10),
      definitionLine: 0,
      bases: [],
      methods: [
        {
          name: "other",
          selection: range(1, 8, 1, 13),
          definitionLine: 1,
          params: ["self"],
          abstractMethod: false,
          overrideDecorated: false,
          body: { kind: "empty" },
          unusedReceiver: null,
        },
      ],
      attributes: [],
    },
  ],
  suppressions: [],
  shadowings: [],
};

const BASE_OUTLINE: OutlineItem[] = [
  {
    name: "Base",
    detail: null,
    kind: "class",
    range: range(0, 0, 2, 8),
    selection_range: range(0, 6, 0, 10),
    children: [
      {
        name: "other",
        detail: null,
        kind: "method",
        range: range(1, 4, 2, 8),
        selection_range: range(1, 8, 1, 13),
        children: [],
      },
    ],
  },
];

const views: EditorView[] = [];

function mount(doc: string) {
  const ctx: EditorDocContext = { doc: DOC, path: PATH, language: "python", uiMode: null, readOnly: false };
  const view = new EditorView({ state: EditorState.create({ doc, extensions: [pythonInheritanceExtension(ctx)] }) });
  views.push(view);
  return view;
}

beforeEach(() => {
  for (const fn of [
    mocks.docOutline,
    mocks.docPythonFacts,
    mocks.docPythonFactsAt,
    mocks.docPythonOutlineAt,
    mocks.docOpen,
    mocks.docClose,
  ])
    fn.mockReset();
  useProject.setState({ settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  setFileDiagnostics(PATH, "Python", []);
  useProject.setState({ settings: null });
});

it("reads another Python file's facts and outline by path, without opening it as a document", async () => {
  mocks.docOutline.mockResolvedValue(CHILD_OUTLINE);
  mocks.docPythonFacts.mockResolvedValue(CHILD_FACTS);
  mocks.docPythonFactsAt.mockResolvedValue(BASE_FACTS);
  mocks.docPythonOutlineAt.mockResolvedValue(BASE_OUTLINE);
  mount(SRC);
  await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1), { timeout: 3000 });
  expect(diagnosticsFor(PATH)).toEqual([
    {
      range: range(2, 8, 2, 11),
      severity: "warning",
      message: "Method 'run' is marked @override but no base class declares it",
      source: "Python",
      code: PYTHON_OVERRIDE_INSPECTION,
    },
  ]);
  expect(mocks.docPythonFactsAt).toHaveBeenCalledWith(BASE_PATH);
  expect(mocks.docPythonOutlineAt).toHaveBeenCalledWith(BASE_PATH);
  expect(mocks.docOpen).not.toHaveBeenCalled();
  expect(mocks.docClose).not.toHaveBeenCalled();
});

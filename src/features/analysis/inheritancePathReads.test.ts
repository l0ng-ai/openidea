import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics, subscribeDiagnostics } from "@/editor/lsp/diagnostics";
import { PYTHON_OVERRIDE_INSPECTION } from "@/platform/inspections";
import {
  emitLocalIdeEvent,
  type ClassInheritance,
  type OutlineItem,
  type PythonFacts,
  type Range,
} from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { pythonInheritanceExtension } from "./inheritanceInspections";

const mocks = vi.hoisted(() => ({
  docOutline: vi.fn<(doc: number) => Promise<unknown>>(),
  docPythonFacts: vi.fn<(doc: number) => Promise<unknown>>(),
  docPythonFactsAt: vi.fn<(path: string) => Promise<unknown>>(),
  docPythonOutlineAt: vi.fn<(path: string) => Promise<unknown>>(),
  docOpen: vi.fn<(path: string) => Promise<unknown>>(),
  docClose: vi.fn<(doc: number) => Promise<unknown>>(),
  projectPythonIndex: vi.fn<() => void>(),
  graphLoaded: true,
  graphPaths: new Set<string>(),
  settleListeners: [] as (() => void)[],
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
vi.mock("@/editor/lsp/availability", async (orig) => ({
  ...(await orig<object>()),
  onServerSettled: (fn: () => void) => {
    mocks.settleListeners.push(fn);
    return () => {};
  },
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
  return {
    ...real,
    projectPythonIndex: async () => {
      mocks.projectPythonIndex();
      return project;
    },
    inheritanceGraphPaths: () => (mocks.graphLoaded ? Promise.resolve(new Set(mocks.graphPaths)) : null),
  };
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

const CHILD_FACTS_TWO_METHODS: PythonFacts = {
  ...CHILD_FACTS,
  classes: [
    {
      ...CHILD_FACTS.classes[0]!,
      methods: [
        ...CHILD_FACTS.classes[0]!.methods,
        {
          name: "stop",
          selection: range(4, 8, 4, 12),
          definitionLine: 3,
          params: ["self"],
          abstractMethod: false,
          overrideDecorated: true,
          body: { kind: "empty" },
          unusedReceiver: null,
        },
      ],
    },
  ],
};

const NO_CLASS_FACTS: PythonFacts = {
  classes: [],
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

const BASE_FACTS_IMPLEMENTING_RUN: PythonFacts = {
  ...BASE_FACTS,
  classes: [
    {
      ...BASE_FACTS.classes[0]!,
      methods: [
        ...BASE_FACTS.classes[0]!.methods,
        {
          name: "run",
          selection: range(1, 8, 1, 11),
          definitionLine: 1,
          params: ["self"],
          abstractMethod: false,
          overrideDecorated: false,
          body: { kind: "other" },
          unusedReceiver: null,
        },
      ],
    },
  ],
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
    mocks.projectPythonIndex,
  ])
    fn.mockReset();
  mocks.graphLoaded = true;
  mocks.graphPaths = new Set(mocks.graph.map((cls) => cls.path));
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

async function runInitial() {
  mocks.docOutline.mockResolvedValue(CHILD_OUTLINE);
  mocks.docPythonFacts.mockResolvedValue(CHILD_FACTS);
  mocks.docPythonFactsAt.mockResolvedValue(BASE_FACTS);
  mocks.docPythonOutlineAt.mockResolvedValue(BASE_OUTLINE);
  mount(SRC);
  await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1), { timeout: 3000 });
}

it("skips the outline request for a Python document without classes", async () => {
  mocks.docOutline.mockResolvedValue(CHILD_OUTLINE);
  mocks.docPythonFacts.mockResolvedValue(NO_CLASS_FACTS);
  const view = mount("VALUE = 1\n");
  await vi.waitFor(() => expect(mocks.docPythonFacts).toHaveBeenCalledTimes(1), { timeout: 3000 });
  await wait(700);
  expect(mocks.docPythonFacts).toHaveBeenCalledWith(DOC);
  expect(mocks.docOutline).not.toHaveBeenCalled();
  expect(mocks.docPythonFactsAt).not.toHaveBeenCalled();
  expect(mocks.docPythonOutlineAt).not.toHaveBeenCalled();
  expect(diagnosticsFor(PATH)).toEqual([]);
  view.dispatch({ changes: { from: 0, insert: "# edited\n" } });
  await vi.waitFor(() => expect(mocks.docPythonFacts).toHaveBeenCalledTimes(2), { timeout: 3000 });
  await wait(700);
  expect(mocks.docOutline).not.toHaveBeenCalled();
  expect(diagnosticsFor(PATH)).toEqual([]);
});

it("keeps the outline request and diagnostics for a Python document with classes", async () => {
  await runInitial();
  expect(mocks.docOutline).toHaveBeenCalledTimes(1);
  expect(mocks.docOutline).toHaveBeenCalledWith(DOC);
  expect(mocks.docPythonFacts).toHaveBeenCalledWith(DOC);
  expect(diagnosticsFor(PATH)).toEqual([
    {
      range: range(2, 8, 2, 11),
      severity: "warning",
      message: "Method 'run' is marked @override but no base class declares it",
      source: "Python",
      code: PYTHON_OVERRIDE_INSPECTION,
    },
  ]);
});

it("clears the diagnostics of a document edited to have no classes without asking for its outline", async () => {
  await runInitial();
  expect(mocks.docOutline).toHaveBeenCalledTimes(1);
  expect(diagnosticsFor(PATH)).toHaveLength(1);
  mocks.docPythonFacts.mockResolvedValue(NO_CLASS_FACTS);
  views[views.length - 1]!.dispatch({ changes: { from: 0, insert: "# edited\n" } });
  await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 3000 });
  await wait(700);
  expect(mocks.docOutline).toHaveBeenCalledTimes(1);
});

it("reuses the active outline and related-file reads for an unchanged-text refresh", async () => {
  await runInitial();
  expect(mocks.docOutline).toHaveBeenCalledTimes(1);
  expect(mocks.docPythonFactsAt).toHaveBeenCalledTimes(1);
  expect(mocks.docPythonOutlineAt).toHaveBeenCalledTimes(1);
  let publications = 0;
  const off = subscribeDiagnostics(PATH, () => {
    publications++;
  });
  try {
    useProject.setState({
      settings: {
        inspections: {
          profile: "default",
          default: { [PYTHON_OVERRIDE_INSPECTION]: { severity: "error" } },
          project: {},
          ideProfiles: {},
          projectProfiles: {},
        },
      } as never,
    });
    await vi.waitFor(() => expect(publications).toBe(1), { timeout: 3000 });
    expect(diagnosticsFor(PATH)[0]).toMatchObject({ severity: "error" });
    expect(mocks.docOutline).toHaveBeenCalledTimes(1);
    expect(mocks.docPythonFactsAt).toHaveBeenCalledTimes(1);
    expect(mocks.docPythonOutlineAt).toHaveBeenCalledTimes(1);
  } finally {
    off();
  }
});

it("refreshes when a base file changes and re-reads it, reusing the active outline", async () => {
  await runInitial();
  mocks.docPythonFactsAt.mockResolvedValue(BASE_FACTS_IMPLEMENTING_RUN);
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [BASE_PATH], removed: [] });
  await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 3000 });
  expect(mocks.docOutline).toHaveBeenCalledTimes(1);
  expect(mocks.docPythonFactsAt).toHaveBeenCalledTimes(2);
  expect(mocks.docPythonOutlineAt).toHaveBeenCalledTimes(2);
});

it("refreshes a document when one of its related paths changes even if the graph does not know it", async () => {
  await runInitial();
  mocks.graphPaths = new Set([PATH]);
  mocks.docPythonFactsAt.mockResolvedValue(BASE_FACTS_IMPLEMENTING_RUN);
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [BASE_PATH], removed: [] });
  await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 3000 });
  expect(mocks.docPythonFactsAt).toHaveBeenCalledTimes(2);
  expect(mocks.docPythonOutlineAt).toHaveBeenCalledTimes(2);
});

it("does not re-read outlines or facts when an unrelated Python file changes", async () => {
  await runInitial();
  let publications = 0;
  const off = subscribeDiagnostics(PATH, () => {
    publications++;
  });
  try {
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: ["/p/other.py"], removed: [] });
    await wait(700);
    expect(publications).toBe(0);
    expect(mocks.docOutline).toHaveBeenCalledTimes(1);
    expect(mocks.docPythonFacts).toHaveBeenCalledTimes(1);
    expect(mocks.docPythonFactsAt).toHaveBeenCalledTimes(1);
    expect(mocks.docPythonOutlineAt).toHaveBeenCalledTimes(1);
  } finally {
    off();
  }
});

it("refreshes a document when its own file changes even if the graph knows no paths", async () => {
  await runInitial();
  mocks.graphPaths = new Set();
  let publications = 0;
  const off = subscribeDiagnostics(PATH, () => {
    publications++;
  });
  try {
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [PATH], removed: [] });
    await vi.waitFor(() => expect(mocks.projectPythonIndex).toHaveBeenCalledTimes(2), { timeout: 3000 });
    await wait(300);
    // The unchanged text reuses its facts and outline, so the re-run finds the same
    // diagnostics and does not publish them again.
    expect(publications).toBe(0);
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(mocks.docOutline).toHaveBeenCalledTimes(1);
    expect(mocks.docPythonFactsAt).toHaveBeenCalledTimes(1);
  } finally {
    off();
  }
});

it("refreshes open documents when the inheritance graph is unknown", async () => {
  await runInitial();
  mocks.graphLoaded = false;
  let publications = 0;
  const off = subscribeDiagnostics(PATH, () => {
    publications++;
  });
  try {
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: ["/p/other.py"], removed: [] });
    await vi.waitFor(() => expect(mocks.projectPythonIndex).toHaveBeenCalledTimes(2), { timeout: 3000 });
    await wait(300);
    expect(publications).toBe(0);
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(mocks.docOutline).toHaveBeenCalledTimes(1);
    expect(mocks.docPythonFactsAt).toHaveBeenCalledTimes(1);
  } finally {
    off();
  }
});

it("refreshes every open document and re-reads outlines and related files when the server settles", async () => {
  await runInitial();
  expect(mocks.settleListeners.length).toBeGreaterThan(0);
  mocks.docPythonFactsAt.mockResolvedValue(BASE_FACTS_IMPLEMENTING_RUN);
  for (const settle of mocks.settleListeners) settle();
  await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 3000 });
  expect(mocks.docOutline).toHaveBeenCalledTimes(2);
  expect(mocks.docPythonFactsAt).toHaveBeenCalledTimes(2);
  expect(mocks.docPythonOutlineAt).toHaveBeenCalledTimes(2);
});

it("publishes only once when the analysis re-runs with unchanged diagnostics", async () => {
  await runInitial();
  let publications = 0;
  const off = subscribeDiagnostics(PATH, () => {
    publications++;
  });
  try {
    views[views.length - 1]!.dispatch({ changes: { from: 0, insert: "# comment\n" } });
    await vi.waitFor(() => expect(mocks.docOutline).toHaveBeenCalledTimes(2), { timeout: 3000 });
    await wait(300);
    expect(mocks.docPythonFacts).toHaveBeenCalledTimes(2);
    expect(publications).toBe(0);
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  } finally {
    off();
  }
});

it("republishes when the diagnostics change", async () => {
  await runInitial();
  let publications = 0;
  const off = subscribeDiagnostics(PATH, () => {
    publications++;
  });
  try {
    mocks.docPythonFacts.mockResolvedValue(CHILD_FACTS_TWO_METHODS);
    views[views.length - 1]!.dispatch({ changes: { from: 0, insert: "# comment\n" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(2), { timeout: 3000 });
    expect(publications).toBe(1);
    expect(diagnosticsFor(PATH).map((d) => d.message)).toEqual([
      "Method 'run' is marked @override but no base class declares it",
      "Method 'stop' is marked @override but no base class declares it",
    ]);
  } finally {
    off();
  }
});

it("publishes again after the editor is destroyed and remounted on the same content", async () => {
  mocks.docOutline.mockResolvedValue(CHILD_OUTLINE);
  mocks.docPythonFacts.mockResolvedValue(CHILD_FACTS);
  mocks.docPythonFactsAt.mockResolvedValue(BASE_FACTS);
  mocks.docPythonOutlineAt.mockResolvedValue(BASE_OUTLINE);
  const view = mount(SRC);
  await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1), { timeout: 3000 });
  let publications = 0;
  const off = subscribeDiagnostics(PATH, () => {
    publications++;
  });
  try {
    view.destroy();
    views.splice(views.indexOf(view), 1);
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(publications).toBe(1);
    mount(SRC);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1), { timeout: 3000 });
    expect(publications).toBe(2);
  } finally {
    off();
  }
});

it("publishes again when its diagnostics are cleared and the analysis re-runs unchanged", async () => {
  await runInitial();
  let publications = 0;
  const off = subscribeDiagnostics(PATH, () => {
    publications++;
  });
  try {
    setFileDiagnostics(PATH, "Python", []);
    expect(diagnosticsFor(PATH)).toEqual([]);
    const cleared = publications;
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [PATH], removed: [] });
    await vi.waitFor(() => expect(publications).toBe(cleared + 1), { timeout: 3000 });
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  } finally {
    off();
  }
});

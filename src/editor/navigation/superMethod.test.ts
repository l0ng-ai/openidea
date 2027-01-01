import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { ClassInheritance, HierarchyItem, Location, OutlineItem } from "@/platform/ipc";
import type { commands } from "@/platform/ipc";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { useEditorRegistry, type EditorDocContext, type TextEditorHandle } from "@/editor/api";

const nav = vi.hoisted(() => ({ navigateTo: vi.fn(async (_loc: Location) => {}) }));
vi.mock("@/editor/lsp/navigation", async (orig) => ({
  ...(await orig<typeof import("@/editor/lsp/navigation")>()),
  navigateTo: nav.navigateTo,
}));

const ipc = vi.hoisted(() => ({
  docOutline: vi.fn<typeof commands.docOutline>(),
  docPythonOutlineAt: vi.fn<typeof commands.docPythonOutlineAt>(),
  docOpen: vi.fn(),
  docClose: vi.fn(),
  navInheritance: vi.fn<typeof commands.navInheritance>(),
  lspTypeHierarchy: vi.fn<typeof commands.lspTypeHierarchy>(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: { ...real.commands, ...ipc },
  };
});
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<object>()),
  Channel: class {
    onmessage = () => {};
  },
}));

const { lspDoc } = await import("@/editor/lsp/lsp");
const { registerNavigationActions } = await import("./index");
const { forgetInheritanceGraph } = await import("./inheritanceGraph");

const CHILD_DOC = "class Child(Base):\n    def run(self):\n        pass\n";
const CHILD_OUTLINE: OutlineItem[] = [
  {
    name: "Child",
    detail: null,
    kind: "class",
    range: { start: { line: 0, col: 0 }, end: { line: 2, col: 8 } },
    selection_range: { start: { line: 0, col: 6 }, end: { line: 0, col: 11 } },
    children: [method("run", 1)],
  },
];
const BASE_OUTLINE: OutlineItem[] = [
  {
    name: "Base",
    detail: null,
    kind: "class",
    range: { start: { line: 0, col: 0 }, end: { line: 2, col: 8 } },
    selection_range: { start: { line: 0, col: 6 }, end: { line: 0, col: 10 } },
    children: [method("run", 1)],
  },
];
const CLASSES: ClassInheritance[] = [
  { path: "/p/base.py", name: "Base", line: 0, col: 6, bases: [] },
  { path: "/p/child.py", name: "Child", line: 0, col: 6, bases: ["Base"] },
];

function method(name: string, line: number): OutlineItem {
  return {
    name,
    detail: null,
    kind: "method",
    range: { start: { line, col: 4 }, end: { line: line + 1, col: 8 } },
    selection_range: { start: { line, col: 8 }, end: { line, col: 8 + name.length } },
    children: [],
  };
}

const views: EditorView[] = [];
let unregister: () => void;

function mount(doc: string, ctx: EditorDocContext, caretText = "run"): TextEditorHandle {
  const caret = doc.lastIndexOf(caretText);
  const view = new EditorView({
    state: EditorState.create({ doc, selection: { anchor: caret }, extensions: [lspDoc.of(ctx)] }),
  });
  views.push(view);
  const handle = { view, ctx } as TextEditorHandle;
  useEditorRegistry.setState({ active: handle, editors: new Set([handle]) });
  return handle;
}

function addEditor(doc: string, ctx: EditorDocContext): TextEditorHandle {
  const view = new EditorView({ state: EditorState.create({ doc, extensions: [lspDoc.of(ctx)] }) });
  views.push(view);
  const handle = { view, ctx } as TextEditorHandle;
  useEditorRegistry.setState((s) => ({ editors: new Set([...s.editors, handle]) }));
  return handle;
}

beforeEach(() => {
  vi.clearAllMocks();
  setContext("textEditorActive", true);
  setContext("editorFocus", false);
  setContext("toolWindowFocus", false);
  setContext("embeddedEditorFocus", false);
  ipc.docOutline.mockImplementation(async (doc: number) => ({
    status: "ok",
    data: doc === 7 ? CHILD_OUTLINE : BASE_OUTLINE,
  }));
  ipc.docPythonOutlineAt.mockResolvedValue({ status: "ok", data: BASE_OUTLINE });
  ipc.navInheritance.mockResolvedValue({ status: "ok", data: CLASSES });
  ipc.docClose.mockResolvedValue({ status: "ok", data: null });
  ipc.docOpen.mockResolvedValue({ status: "ok", data: { id: 9 } });
  unregister = registerNavigationActions();
});

afterEach(() => {
  unregister();
  for (const view of views.splice(0)) view.destroy();
  useEditorRegistry.setState({ active: null, editors: new Set() });
  forgetInheritanceGraph();
  setContext("textEditorActive", false);
  setContext("editorFocus", false);
  setContext("toolWindowFocus", false);
  setContext("embeddedEditorFocus", false);
});

describe("Super Method on Python", () => {
  it("reads a supertype's outline by path instead of opening its file", async () => {
    mount(CHILD_DOC, { doc: 7, path: "/p/child.py", language: "python", uiMode: "Python", readOnly: false });
    await executeAction("navigate.superMethod");
    await vi.waitFor(() => expect(nav.navigateTo).toHaveBeenCalledOnce());
    expect(nav.navigateTo).toHaveBeenCalledWith({
      path: "/p/base.py",
      range: { start: { line: 1, col: 8 }, end: { line: 1, col: 11 } },
    });
    expect(ipc.docPythonOutlineAt).toHaveBeenCalledWith("/p/base.py");
    expect(ipc.docOutline).toHaveBeenCalledTimes(1);
    expect(ipc.docOutline).toHaveBeenCalledWith(7);
    expect(ipc.docOpen).not.toHaveBeenCalled();
    expect(ipc.docClose).not.toHaveBeenCalled();
  });

  it("keeps the server outline for a base declared in the open file", async () => {
    const sameFile =
      "class Base:\n    def run(self):\n        pass\n\nclass Child(Base):\n    def run(self):\n        pass\n";
    const outline: OutlineItem[] = [
      {
        name: "Base",
        detail: null,
        kind: "class",
        range: { start: { line: 0, col: 0 }, end: { line: 2, col: 8 } },
        selection_range: { start: { line: 0, col: 6 }, end: { line: 0, col: 10 } },
        children: [method("run", 1)],
      },
      {
        name: "Child",
        detail: null,
        kind: "class",
        range: { start: { line: 4, col: 0 }, end: { line: 6, col: 8 } },
        selection_range: { start: { line: 4, col: 6 }, end: { line: 4, col: 11 } },
        children: [method("run", 5)],
      },
    ];
    const classes: ClassInheritance[] = [
      { path: "/p/child.py", name: "Base", line: 0, col: 6, bases: [] },
      { path: "/p/child.py", name: "Child", line: 4, col: 6, bases: ["Base"] },
    ];
    ipc.docOutline.mockResolvedValue({ status: "ok", data: outline });
    ipc.navInheritance.mockResolvedValue({ status: "ok", data: classes });
    mount(sameFile, { doc: 7, path: "/p/child.py", language: "python", uiMode: "Python", readOnly: false });
    await executeAction("navigate.superMethod");
    await vi.waitFor(() => expect(nav.navigateTo).toHaveBeenCalledOnce());
    expect(nav.navigateTo).toHaveBeenCalledWith({
      path: "/p/child.py",
      range: { start: { line: 1, col: 8 }, end: { line: 1, col: 11 } },
    });
    expect(ipc.docOutline).toHaveBeenCalledTimes(2);
    expect(ipc.docOutline).toHaveBeenNthCalledWith(1, 7);
    expect(ipc.docOutline).toHaveBeenNthCalledWith(2, 7);
    expect(ipc.docPythonOutlineAt).not.toHaveBeenCalled();
    expect(ipc.docOpen).not.toHaveBeenCalled();
  });

  it("keeps the server outline for a supertype file open in another editor", async () => {
    mount(CHILD_DOC, { doc: 7, path: "/p/child.py", language: "python", uiMode: "Python", readOnly: false });
    addEditor("class Base:\n    def run(self):\n        pass\n", {
      doc: 8,
      path: "/p/base.py",
      language: "python",
      uiMode: "Python",
      readOnly: false,
    });
    await executeAction("navigate.superMethod");
    await vi.waitFor(() => expect(nav.navigateTo).toHaveBeenCalledOnce());
    expect(ipc.docOutline).toHaveBeenCalledWith(8);
    expect(ipc.docPythonOutlineAt).not.toHaveBeenCalled();
    expect(ipc.docOpen).not.toHaveBeenCalled();
  });
});

describe("Super Method on other languages", () => {
  it("keeps opening a closed supertype file on the server", async () => {
    const base: HierarchyItem = {
      name: "Base",
      kind: "class",
      detail: null,
      path: "/p/Base.java",
      range: { start: { line: 0, col: 0 }, end: { line: 2, col: 1 } },
      selectionRange: { start: { line: 0, col: 6 }, end: { line: 0, col: 10 } },
      fromRanges: [],
    };
    const child: OutlineItem[] = [
      {
        name: "Child",
        detail: null,
        kind: "class",
        range: { start: { line: 0, col: 0 }, end: { line: 2, col: 1 } },
        selection_range: { start: { line: 0, col: 6 }, end: { line: 0, col: 11 } },
        children: [method("run", 1)],
      },
    ];
    const baseOutline: OutlineItem[] = [
      {
        name: "Base",
        detail: null,
        kind: "class",
        range: { start: { line: 0, col: 0 }, end: { line: 2, col: 1 } },
        selection_range: { start: { line: 0, col: 6 }, end: { line: 0, col: 10 } },
        children: [method("run", 1)],
      },
    ];
    ipc.lspTypeHierarchy.mockResolvedValue({ status: "ok", data: [base] });
    ipc.docOutline.mockImplementation(async (doc: number) => ({
      status: "ok",
      data: doc === 7 ? child : baseOutline,
    }));
    mount("class Child extends Base {\n    void run() {}\n}\n", {
      doc: 7,
      path: "/p/Child.java",
      language: "java",
      uiMode: "Java",
      readOnly: false,
    });
    await executeAction("navigate.superMethod");
    await vi.waitFor(() => expect(nav.navigateTo).toHaveBeenCalledOnce());
    expect(ipc.docOpen).toHaveBeenCalledWith("/p/Base.java");
    expect(ipc.docOutline).toHaveBeenCalledWith(9);
    expect(ipc.docPythonOutlineAt).not.toHaveBeenCalled();
  });
});

import { EditorState } from "@codemirror/state";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { _emitEditorEvent, useEditorRegistry, type TextEditorHandle } from "@/editor/api";
import { forgetInheritanceGraph } from "@/editor/navigation/inheritanceGraph";
import type { ClassInheritance, OutlineItem } from "@/platform/ipc";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { setIndexing } from "@/workbench/tasks";
import { useLiveOutline, useOutline, useStructureOptions } from "../structure/store";

const ipc = vi.hoisted(() => ({
  docOutline: vi.fn(),
  docPythonOutlineAt: vi.fn(),
  docOpen: vi.fn(),
  docClose: vi.fn(),
  navInheritance: vi.fn(),
}));
vi.mock("@/bindings", async (original) => {
  const real = await original<typeof import("@/bindings")>();
  return { ...real, commands: { ...real.commands, ...ipc } };
});
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
vi.mock("@/editor/lsp/lsp", async (original) => ({
  ...(await original<typeof import("@/editor/lsp/lsp")>()),
  lspRequest: async (run: () => Promise<{ data: unknown }>) => (await run()).data,
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ listen: async () => () => {} }),
}));

const childPath = "/workspace/package/child.py";
const basePath = "/workspace/package/base.py";
const otherPath = "/workspace/package/other.py";
const symbol = (name: string, kind: OutlineItem["kind"], line: number, children: OutlineItem[] = []): OutlineItem => {
  const range = { start: { line, col: 6 }, end: { line, col: 12 } };
  return { name, kind, range, selection_range: range, detail: null, children };
};

const method = symbol("fit", "method", 12);
const base = symbol("Base", "class", 10, [method]);
const child = symbol("Child", "class", 3);
const other = symbol("Other", "class", 0);
const classes: ClassInheritance[] = [
  { path: basePath, name: "Base", line: 10, col: 6, bases: [] },
  { path: childPath, name: "Child", line: 3, col: 6, bases: ["Base"] },
];

function editor(doc: number, path: string, source = "class Child(Base):\n    pass"): TextEditorHandle {
  const state = EditorState.create({ doc: source });
  return { view: { state }, ctx: { doc, path, language: "python" } } as TextEditorHandle;
}

beforeEach(() => {
  ipc.docOutline.mockImplementation(async (doc: number) => ({
    status: "ok",
    data: doc === 11 ? [child] : doc === 22 ? [base] : [other],
  }));
  ipc.docPythonOutlineAt.mockResolvedValue({ status: "ok", data: [base] });
  ipc.docOpen.mockResolvedValue({ status: "ok", data: { id: 99 } });
  ipc.docClose.mockResolvedValue({ status: "ok", data: null });
  ipc.navInheritance.mockResolvedValue({ status: "ok", data: classes });
  useStructureOptions.setState({ showPythonInherited: true, showInherited: false });
  setIndexing(false, 0, 0);
  forgetInheritanceGraph();
  emitLocalIdeEvent({ type: "lspRefresh", kind: "inheritance", server: 1 });
});

afterEach(() => {
  cleanup();
  useEditorRegistry.setState({ active: null, editors: new Set() });
  useOutline.setState({
    doc: null,
    path: null,
    language: null,
    items: null,
    flutter: null,
    loading: false,
    error: null,
    inheritedSupported: false,
    inherited: null,
  });
  useStructureOptions.setState(useStructureOptions.getInitialState());
  setIndexing(false, 0, 0);
  forgetInheritanceGraph();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it("reuses the active and ancestor outlines when the same document reloads", async () => {
  const active = editor(11, childPath);
  useEditorRegistry.setState({ active, editors: new Set([active]) });
  const outline = renderHook(useLiveOutline);
  try {
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));
    expect(ipc.docOutline).toHaveBeenCalledTimes(1);
    expect(ipc.docOutline).toHaveBeenCalledWith(11);
    expect(ipc.docPythonOutlineAt).toHaveBeenCalledTimes(1);
    expect(ipc.docPythonOutlineAt).toHaveBeenCalledWith(basePath);
    expect(ipc.docOpen).not.toHaveBeenCalled();

    act(() => useStructureOptions.setState({ showPythonInherited: false }));
    await waitFor(() => expect(useOutline.getState().inherited).toBeNull());
    act(() => useStructureOptions.setState({ showPythonInherited: true }));
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));

    expect(ipc.docOutline).toHaveBeenCalledTimes(1);
    expect(ipc.docOutline).toHaveBeenCalledWith(11);
    expect(ipc.docPythonOutlineAt).toHaveBeenCalledTimes(1);
    expect(ipc.docPythonOutlineAt).toHaveBeenCalledWith(basePath);
  } finally {
    outline.unmount();
  }
});

it("recomputes inherited members when indexing completes without refetching the outline", async () => {
  ipc.navInheritance
    .mockResolvedValueOnce({ status: "ok", data: [] })
    .mockResolvedValue({ status: "ok", data: classes });
  const active = editor(11, childPath);
  useEditorRegistry.setState({ active, editors: new Set([active]) });
  setIndexing(true, 0, 0);
  const outline = renderHook(useLiveOutline);
  try {
    await waitFor(() => expect(useOutline.getState().inherited).toEqual(new Map()));
    expect(ipc.docOutline).toHaveBeenCalledTimes(1);
    expect(ipc.docPythonOutlineAt).not.toHaveBeenCalled();

    act(() => setIndexing(false, 2, 3));
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));

    expect(ipc.docOutline).toHaveBeenCalledTimes(1);
    expect(ipc.docOutline).toHaveBeenCalledWith(11);
    expect(ipc.docPythonOutlineAt).toHaveBeenCalledTimes(1);
    expect(ipc.docPythonOutlineAt).toHaveBeenCalledWith(basePath);
  } finally {
    outline.unmount();
  }
});

it("keeps the inherited map when a reload computes the same members", async () => {
  const active = editor(11, childPath);
  useEditorRegistry.setState({ active, editors: new Set([active]) });
  setIndexing(true, 0, 0);
  const outline = renderHook(useLiveOutline);
  const changed: unknown[] = [];
  const unsubscribe = useOutline.subscribe((s, prev) => {
    if (s.inherited !== prev.inherited) changed.push(s.inherited);
  });
  try {
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));
    changed.length = 0;
    const before = useOutline.getState().inherited;

    act(() => setIndexing(false, 2, 3));
    await waitFor(() => expect(ipc.navInheritance).toHaveBeenCalledTimes(2));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(useOutline.getState().inherited).toBe(before);
    expect(changed).toEqual([]);
    expect(ipc.docOutline).toHaveBeenCalledTimes(1);
    expect(ipc.docPythonOutlineAt).toHaveBeenCalledTimes(1);
  } finally {
    unsubscribe();
    outline.unmount();
  }
});

it("retries an ancestor outline after a failed read", async () => {
  ipc.docPythonOutlineAt
    .mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValue({ status: "ok", data: [base] });
  const active = editor(11, childPath);
  useEditorRegistry.setState({ active, editors: new Set([active]) });
  const outline = renderHook(useLiveOutline);
  try {
    await waitFor(() => expect(useOutline.getState().inherited).toEqual(new Map()));
    expect(ipc.docPythonOutlineAt).toHaveBeenCalledTimes(1);

    act(() => useStructureOptions.setState({ showPythonInherited: false }));
    await waitFor(() => expect(useOutline.getState().inherited).toBeNull());
    act(() => useStructureOptions.setState({ showPythonInherited: true }));
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));

    expect(ipc.docPythonOutlineAt).toHaveBeenCalledTimes(2);
    expect(ipc.docOutline).toHaveBeenCalledTimes(1);
  } finally {
    outline.unmount();
  }
});

it("invalidates an ancestor outline on fsChanged for its path only", async () => {
  const active = editor(11, childPath);
  useEditorRegistry.setState({ active, editors: new Set([active]) });
  const outline = renderHook(useLiveOutline);
  try {
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));

    act(() => emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [basePath], removed: [] }));
    act(() => useStructureOptions.setState({ showPythonInherited: false }));
    await waitFor(() => expect(useOutline.getState().inherited).toBeNull());
    act(() => useStructureOptions.setState({ showPythonInherited: true }));
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));
    expect(ipc.docOutline).toHaveBeenCalledTimes(1);
    expect(ipc.docPythonOutlineAt).toHaveBeenCalledTimes(2);

    act(() => emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [childPath], removed: [] }));
    act(() => useStructureOptions.setState({ showPythonInherited: false }));
    await waitFor(() => expect(useOutline.getState().inherited).toBeNull());
    act(() => useStructureOptions.setState({ showPythonInherited: true }));
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));
    expect(ipc.docOutline).toHaveBeenCalledTimes(2);
    expect(ipc.docOutline).toHaveBeenLastCalledWith(11);
    expect(ipc.docPythonOutlineAt).toHaveBeenCalledTimes(2);
  } finally {
    outline.unmount();
  }
});

it("invalidates active and ancestor outlines on lspRefresh", async () => {
  const active = editor(11, childPath);
  useEditorRegistry.setState({ active, editors: new Set([active]) });
  const outline = renderHook(useLiveOutline);
  try {
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));

    act(() => emitLocalIdeEvent({ type: "lspRefresh", kind: "inheritance", server: 1 }));
    act(() => useStructureOptions.setState({ showPythonInherited: false }));
    await waitFor(() => expect(useOutline.getState().inherited).toBeNull());
    act(() => useStructureOptions.setState({ showPythonInherited: true }));
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));

    expect(ipc.docOutline).toHaveBeenCalledTimes(2);
    expect(ipc.docOutline).toHaveBeenLastCalledWith(11);
    expect(ipc.docPythonOutlineAt).toHaveBeenCalledTimes(2);
    expect(ipc.docPythonOutlineAt).toHaveBeenLastCalledWith(basePath);
  } finally {
    outline.unmount();
  }
});

it("invalidates active and ancestor outlines when a server settles", async () => {
  const now = vi.spyOn(Date, "now");
  const active = editor(11, childPath);
  useEditorRegistry.setState({ active, editors: new Set([active]) });
  const outline = renderHook(useLiveOutline);
  try {
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));

    now.mockReturnValue(1_000_000);
    act(() =>
      emitLocalIdeEvent({ type: "languageServer", server: 41, name: "basedpyright", status: "busy", message: null }),
    );
    now.mockReturnValue(1_003_000);
    act(() =>
      emitLocalIdeEvent({ type: "languageServer", server: 41, name: "basedpyright", status: "ready", message: null }),
    );
    now.mockRestore();
    act(() => useStructureOptions.setState({ showPythonInherited: false }));
    await waitFor(() => expect(useOutline.getState().inherited).toBeNull());
    act(() => useStructureOptions.setState({ showPythonInherited: true }));
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));

    expect(ipc.docOutline).toHaveBeenCalledTimes(2);
    expect(ipc.docOutline).toHaveBeenLastCalledWith(11);
    expect(ipc.docPythonOutlineAt).toHaveBeenCalledTimes(2);
    expect(ipc.docPythonOutlineAt).toHaveBeenLastCalledWith(basePath);
  } finally {
    outline.unmount();
  }
});

it("invalidates the active outline when the active document changes", async () => {
  const active = editor(11, childPath);
  useEditorRegistry.setState({ active, editors: new Set([active]) });
  const outline = renderHook(useLiveOutline);
  try {
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));

    // The document change event invalidates the cached outline even when the Text snapshot is the same.
    act(() =>
      _emitEditorEvent({ type: "docChanged", doc: 11, path: childPath, baseVersion: 1, version: 2, changes: [] }),
    );
    act(() => useStructureOptions.setState({ showPythonInherited: false }));
    await waitFor(() => expect(useOutline.getState().inherited).toBeNull());
    act(() => useStructureOptions.setState({ showPythonInherited: true }));
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));

    expect(ipc.docOutline).toHaveBeenCalledTimes(2);
    expect(ipc.docOutline).toHaveBeenLastCalledWith(11);
    expect(ipc.docPythonOutlineAt).toHaveBeenCalledTimes(1);
  } finally {
    outline.unmount();
  }
});

it("does not reuse an active outline for a different document text or path", async () => {
  const active = editor(11, childPath);
  useEditorRegistry.setState({ active, editors: new Set([active]) });
  const outline = renderHook(useLiveOutline);
  try {
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));

    const edited = editor(11, childPath, "class Child(Base):\n    x = 1");
    act(() => useEditorRegistry.setState({ active: edited, editors: new Set([edited]) }));
    act(() => useStructureOptions.setState({ showPythonInherited: false }));
    await waitFor(() => expect(useOutline.getState().inherited).toBeNull());
    act(() => useStructureOptions.setState({ showPythonInherited: true }));
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));
    expect(ipc.docOutline).toHaveBeenCalledTimes(2);
    expect(ipc.docOutline).toHaveBeenLastCalledWith(11);

    // Another document and path sharing the same editor state / Text must not reuse this outline.
    const otherEditor = {
      view: edited.view,
      ctx: { doc: 12, path: otherPath, language: "python" },
    } as TextEditorHandle;
    act(() => useEditorRegistry.setState({ active: otherEditor, editors: new Set([otherEditor]) }));
    await waitFor(() => expect(useOutline.getState().items).toEqual([other]));
    expect(ipc.docOutline).toHaveBeenCalledTimes(3);
    expect(ipc.docOutline).toHaveBeenLastCalledWith(12);
  } finally {
    outline.unmount();
  }
});

it("invalidates an ancestor outline read from an open editor when that editor changes", async () => {
  const active = editor(11, childPath);
  const parent = editor(22, basePath, "class Base:\n    def fit(self): pass");
  useEditorRegistry.setState({ active, editors: new Set([active, parent]) });
  const outline = renderHook(useLiveOutline);
  try {
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));
    expect(ipc.docOutline).toHaveBeenCalledWith(22);
    expect(ipc.docPythonOutlineAt).not.toHaveBeenCalled();
    const callsFor = (doc: number) => ipc.docOutline.mock.calls.filter((call) => call[0] === doc).length;
    const openReads = callsFor(22);

    act(() =>
      _emitEditorEvent({ type: "docChanged", doc: 22, path: basePath, baseVersion: 1, version: 2, changes: [] }),
    );
    act(() => useStructureOptions.setState({ showPythonInherited: false }));
    await waitFor(() => expect(useOutline.getState().inherited).toBeNull());
    act(() => useStructureOptions.setState({ showPythonInherited: true }));
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(1));

    expect(callsFor(22)).toBe(openReads + 1);
    expect(callsFor(11)).toBe(1);
  } finally {
    outline.unmount();
  }
});

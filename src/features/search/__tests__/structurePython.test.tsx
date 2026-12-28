import { EditorState } from "@codemirror/state";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useEditorRegistry, type TextEditorHandle } from "@/editor/api";
import { forgetInheritanceGraph } from "@/editor/navigation/inheritanceGraph";
import { executeAction } from "@/platform/actions";
import { emitLocalIdeEvent, type ClassInheritance, type OutlineItem } from "@/platform/ipc";
import { setIndexing } from "@/workbench/tasks";
import { activate } from "../index";
import { FileStructureOverlay } from "../structure/StructureView";
import { inheritedDeps, useLiveOutline, useOutline, useStructureOptions } from "../structure/store";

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
vi.mock("@/editor/lsp/lsp", async (original) => ({
  ...(await original<typeof import("@/editor/lsp/lsp")>()),
  lspRequest: async (run: () => Promise<{ data: unknown }>) => (await run()).data,
}));

const basePath = "/workspace/package/model.py";
const childPath = "/workspace/package/child.py";
const symbol = (name: string, kind: OutlineItem["kind"], line: number, children: OutlineItem[] = []): OutlineItem => {
  const range = { start: { line, col: 6 }, end: { line, col: 12 } };
  return { name, kind, range, selection_range: range, detail: null, children };
};

afterEach(() => {
  cleanup();
  emitLocalIdeEvent({ type: "lspRefresh", kind: "inheritance", server: 1 });
  useEditorRegistry.setState({ active: null, editors: new Set() });
  useOutline.setState({ doc: null, path: null, items: null, inherited: null, inheritedSupported: false });
  useStructureOptions.setState(useStructureOptions.getInitialState());
  setIndexing(false, 0, 0);
  forgetInheritanceGraph();
  vi.resetAllMocks();
});

it("keeps Python File Structure and its repeat shortcut independent of docked Inherited", async () => {
  const child = symbol("Child", "class", 3);
  ipc.docOutline.mockResolvedValue({ status: "ok", data: [child] });
  ipc.navInheritance.mockResolvedValue({ status: "ok", data: [] });
  const active = {
    view: { state: EditorState.create() },
    ctx: { doc: 11, path: childPath, language: "python" },
  } as TextEditorHandle;
  useEditorRegistry.setState({ active, editors: new Set([active]) });
  const dispose = activate();
  const toggle = () =>
    act(async () => {
      await executeAction("navigate.fileStructure");
    });
  try {
    render(<FileStructureOverlay />);
    await toggle();
    const checkbox = await screen.findByRole("checkbox", { name: "Show inherited members" });
    expect(checkbox).not.toBeChecked();
    expect(ipc.navInheritance).not.toHaveBeenCalled();
    await toggle();
    expect(checkbox).toBeChecked();
    await waitFor(() => expect(useOutline.getState().inherited).toEqual(new Map()));
    await toggle();
    expect(checkbox).not.toBeChecked();
    expect(useStructureOptions.getState()).toMatchObject({ showInherited: false, showPythonInherited: true });
    const docked = renderHook(useLiveOutline);
    await waitFor(() => expect(useOutline.getState().inherited).toEqual(new Map()));
    expect(checkbox).not.toBeChecked();
    docked.unmount();
  } finally {
    act(() => dispose?.());
  }
});

it.each([false, true])(
  "refreshes Python inherited members when indexing completes (outline closed: %s)",
  async (closed) => {
    const method = symbol("fit", "method", 12);
    const base = symbol("Base", "class", 10, [method]);
    const child = symbol("Child", "class", 3);
    const classes: ClassInheritance[] = [
      { path: basePath, name: "Base", line: 10, col: 6, bases: [] },
      { path: childPath, name: "Child", line: 3, col: 6, bases: ["Base"] },
    ];
    ipc.docOutline.mockImplementation(async (doc: number) => ({ status: "ok", data: doc === 22 ? [base] : [child] }));
    ipc.navInheritance
      .mockResolvedValueOnce({ status: "ok", data: [] })
      .mockResolvedValue({ status: "ok", data: classes });

    const active = { ctx: { doc: 11, path: childPath, language: "python" } } as TextEditorHandle;
    const parent = { ctx: { doc: 22, path: basePath, language: "python" } } as TextEditorHandle;
    useEditorRegistry.setState({ active, editors: new Set([active, parent]) });
    useStructureOptions.setState({ showPythonInherited: true });
    setIndexing(true, 0, 0);
    const outline = renderHook(useLiveOutline);
    await waitFor(() => expect(useOutline.getState().inherited).toEqual(new Map()));
    expect(ipc.navInheritance).toHaveBeenCalledTimes(1);

    if (closed) outline.unmount();
    act(() => setIndexing(false, 2, 3));
    if (closed) renderHook(useLiveOutline);
    await waitFor(() =>
      expect(useOutline.getState().inherited).toEqual(
        new Map([
          [
            "3:6",
            [
              {
                item: method,
                path: basePath,
                owner: "Base",
                ownerKind: "class",
                ownerSelection: { line: 10, col: 6 },
              },
            ],
          ],
        ]),
      ),
    );
    expect(ipc.navInheritance).toHaveBeenCalledTimes(2);
  },
);

it("reads a Python supertype's outline by path instead of opening it as a document", async () => {
  const method = symbol("fit", "method", 12);
  const base = symbol("Base", "class", 10, [method]);
  const child = symbol("Child", "class", 3);
  ipc.docOutline.mockResolvedValue({ status: "ok", data: [child] });
  ipc.docPythonOutlineAt.mockResolvedValue({ status: "ok", data: [base] });
  const deps = inheritedDeps(childPath, 11, true);
  expect(await deps.outline(basePath)).toEqual([base]);
  expect(await deps.outline(childPath)).toEqual([child]);
  // The ancestor outline is cached across reads; the active file keeps its server outline.
  expect(ipc.docPythonOutlineAt).toHaveBeenCalledTimes(1);
  expect(ipc.docPythonOutlineAt).toHaveBeenCalledWith(basePath);
  expect(ipc.docOpen).not.toHaveBeenCalled();
  expect(ipc.docClose).not.toHaveBeenCalled();
  expect(ipc.docOutline).toHaveBeenCalledTimes(1);
  expect(ipc.docOutline).toHaveBeenCalledWith(11);
});

it("opens a non-Python supertype file once for repeated inherited outline reads", async () => {
  ipc.docOpen.mockResolvedValue({ status: "ok", data: { id: 23 } });
  ipc.docClose.mockResolvedValue({ status: "ok", data: null });
  ipc.docOutline.mockResolvedValue({ status: "ok", data: [symbol("Base", "class", 0)] });
  const deps = inheritedDeps("/p/Child.java", 11, false);
  await deps.outline("/p/Base.java");
  await deps.outline("/p/Base.java");
  expect(ipc.docOpen).toHaveBeenCalledTimes(1);
  expect(ipc.docOutline).toHaveBeenCalledTimes(1);
});

it("reads a shared Python base outline once for every type in the active file", async () => {
  const method = symbol("fit", "method", 12);
  const base = symbol("Base", "class", 10, [method]);
  const first = symbol("First", "class", 3);
  const second = symbol("Second", "class", 20);
  const classes: ClassInheritance[] = [
    { path: basePath, name: "Base", line: 10, col: 6, bases: [] },
    { path: childPath, name: "First", line: 3, col: 6, bases: ["Base"] },
    { path: childPath, name: "Second", line: 20, col: 6, bases: ["Base"] },
  ];
  ipc.docOutline.mockResolvedValue({ status: "ok", data: [first, second] });
  ipc.docPythonOutlineAt.mockResolvedValue({ status: "ok", data: [base] });
  ipc.navInheritance.mockResolvedValue({ status: "ok", data: classes });

  const active = { ctx: { doc: 11, path: childPath, language: "python" } } as TextEditorHandle;
  useEditorRegistry.setState({ active, editors: new Set([active]) });
  useStructureOptions.setState({ showPythonInherited: true });
  const outline = renderHook(useLiveOutline);
  try {
    await waitFor(() => expect(useOutline.getState().inherited?.size).toBe(2));
  } finally {
    outline.unmount();
  }
  expect(ipc.docPythonOutlineAt).toHaveBeenCalledTimes(1);
  expect(ipc.docPythonOutlineAt).toHaveBeenCalledWith(basePath);
  expect(ipc.docOpen).not.toHaveBeenCalled();
  expect(ipc.docClose).not.toHaveBeenCalled();
  expect(ipc.docOutline).toHaveBeenCalledTimes(1);
  expect(ipc.docOutline).toHaveBeenCalledWith(11);
});

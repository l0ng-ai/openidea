import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useEditorRegistry, type TextEditorHandle } from "@/editor/api";
import { forgetInheritanceGraph } from "@/editor/navigation/inheritanceGraph";
import type { ClassInheritance, OutlineItem } from "@/platform/ipc";
import { setIndexing } from "@/workbench/tasks";
import { useLiveOutline, useOutline, useStructureOptions } from "../structure/store";

const ipc = vi.hoisted(() => ({
  docOutline: vi.fn(),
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
  useEditorRegistry.setState({ active: null, editors: new Set() });
  useOutline.setState({ doc: null, path: null, items: null, inherited: null, inheritedSupported: false });
  useStructureOptions.setState(useStructureOptions.getInitialState());
  setIndexing(false, 0, 0);
  forgetInheritanceGraph();
  vi.resetAllMocks();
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
        new Map([["3:6", [{ item: method, path: basePath, owner: "Base" }]]]),
      ),
    );
    expect(ipc.navInheritance).toHaveBeenCalledTimes(2);
  },
);

import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { HierarchyItem } from "@/bindings";

// The tree mounts the rows of its virtual window only: here the first ten.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 22,
    getVirtualItems: () =>
      Array.from({ length: Math.min(count, 10) }, (_, index) => ({ index, key: index, start: index * 22, size: 22 })),
    measureElement: () => {},
    measure: () => {},
    scrollToIndex: () => {},
  }),
}));

const lspTypeHierarchy = vi.fn(async (): Promise<HierarchyItem[]> => []);
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, call: async <T,>(p: Promise<T>) => p, commands: { ...real.commands, lspTypeHierarchy } };
});
vi.mock("./ipc", async (orig) => ({
  ...(await orig<typeof import("./ipc")>()),
  withDocument: async <T,>(_path: string, fn: (doc: number) => Promise<T>) => fn(1),
  lspRequest: async <T,>(run: () => Promise<T>) => run(),
}));

const { HierarchyView } = await import("./HierarchyView");
const { useHierarchy, childId, ROOT_ID } = await import("./hierarchy");

afterEach(cleanup);

const typeItem = (name: string, line: number): HierarchyItem => ({
  name,
  kind: "class",
  detail: null,
  path: "/p/Types.java",
  range: { start: { line, col: 0 }, end: { line: line + 5, col: 1 } },
  selectionRange: { start: { line, col: 0 }, end: { line, col: name.length } },
  fromRanges: [],
});

it("loads the level ahead of the rows on screen only", async () => {
  const items = Array.from({ length: 200 }, (_, i) => typeItem(`Impl${i}`, i));
  useHierarchy.setState((s) => ({
    mode: "type",
    direction: "outgoing",
    root: { name: "Runnable", path: "/p/Runnable.java", line: 0, col: 0 },
    children: new Map([[ROOT_ID, items.map((item) => ({ id: childId(ROOT_ID, item), item }))]]),
    expanded: [ROOT_ID],
    generation: s.generation + 1,
  }));
  render(<HierarchyView />);
  // The root row and the first nine subtypes are on screen.
  await vi.waitFor(() => expect(useHierarchy.getState().children.size).toBe(10));
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(lspTypeHierarchy).toHaveBeenCalledTimes(9);
});

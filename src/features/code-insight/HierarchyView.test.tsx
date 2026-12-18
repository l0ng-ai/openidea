import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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

const { HierarchyView, useHierarchyOptions } = await import("./HierarchyView");
const { useHierarchy, childId, ROOT_ID } = await import("./hierarchy");

afterEach(() => {
  cleanup();
  useHierarchyOptions.setState({ sortAlphabetically: false });
});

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

it("sorts each level by name with Sort Alphabetically, off by default as in IDEA", () => {
  const items = ["Zeta", "beta10", "Alpha", "beta2"].map((name, i) => typeItem(name, i));
  const alpha = childId(ROOT_ID, items[2]!);
  // Below Alpha: same-named classes in other packages, ordered by package.
  const nested = [
    { ...typeItem("Impl", 10), detail: "com.example.z" },
    { ...typeItem("Base", 11), detail: null },
    { ...typeItem("Impl", 12), detail: "com.example.a" },
  ];
  useHierarchy.setState((s) => ({
    mode: "type",
    direction: "outgoing",
    root: { name: "Runnable", path: "/p/Runnable.java", line: 0, col: 0 },
    children: new Map([
      [ROOT_ID, items.map((item) => ({ id: childId(ROOT_ID, item), item }))],
      [alpha, nested.map((item) => ({ id: childId(alpha, item), item }))],
    ]),
    expanded: [ROOT_ID, alpha],
    generation: s.generation + 1,
  }));
  expect(useHierarchyOptions.getState().sortAlphabetically).toBe(false);
  render(<HierarchyView />);
  // "name:line" from each row's tooltip; the line tells the two Impl classes apart.
  const rows = () =>
    screen.getAllByRole("treeitem").map((row) => {
      const [name, location] = (row.querySelector("[title]")?.getAttribute("title") ?? "").split("\n");
      return `${name}:${location?.split(":").pop()}`;
    });
  const unsorted = ["Runnable:1", "Zeta:1", "beta10:2", "Alpha:3", "Impl:11", "Base:12", "Impl:13", "beta2:4"];
  expect(rows()).toEqual(unsorted);

  const sort = screen.getByRole("button", { name: "Sort Alphabetically" });
  expect(sort.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(sort);
  expect(sort.getAttribute("aria-pressed")).toBe("true");
  expect(rows()).toEqual(["Runnable:1", "Alpha:3", "Base:12", "Impl:13", "Impl:11", "beta2:4", "beta10:2", "Zeta:1"]);
  expect(JSON.parse(localStorage.getItem("openidea.hierarchy.view.v1") ?? "{}")).toMatchObject({
    sortAlphabetically: true,
  });

  fireEvent.click(sort);
  expect(rows()).toEqual(unsorted);
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { MenuItem } from "@/ui";
import type { Usage, UsageSearch } from "./usages";

const contextMenu = vi.fn<(e: unknown, items: MenuItem[]) => void>();
const openCodeLocation = vi.fn();
vi.mock(import("@/ui"), async (importOriginal) => ({
  ...(await importOriginal()),
  showContextMenu: ((e: unknown, items: MenuItem[]) => contextMenu(e, items)) as never,
}));
vi.mock(import("@/platform/ipc"), async (importOriginal) => ({
  ...(await importOriginal()),
  commands: { fsReadText: (path: string) => path } as never,
  call: (async () => "") as never,
}));
vi.mock(import("@/editor/api"), async (importOriginal) => ({
  ...(await importOriginal()),
  editorsFor: () => [],
  openCodeLocation: ((...args: unknown[]) => openCodeLocation(...args)) as never,
}));

const { UsagesView } = await import("./UsagesView");
const { useUsages } = await import("./usages");

const usage = (path: string, line: number, text: string): Usage => ({
  path,
  line,
  col: text.indexOf("total"),
  endCol: text.indexOf("total") + 5,
  text,
});

const SEARCH: UsageSearch = {
  id: 0,
  symbol: "total",
  loading: false,
  error: null,
  note: null,
  rerun: null,
  scope: "project",
  groups: [
    {
      path: "/p/src/cart.ts",
      usages: [usage("/p/src/cart.ts", 3, "total = 0;"), usage("/p/src/cart.ts", 11, "    return total;")],
    },
    { path: "/p/main.ts", usages: [usage("/p/main.ts", 0, "print(total)")] },
  ],
};

function menuFor(row: HTMLElement): MenuItem[] {
  contextMenu.mockClear();
  fireEvent.contextMenu(row);
  expect(contextMenu).toHaveBeenCalledTimes(1);
  return contextMenu.mock.calls[0]![1];
}
const labels = (items: MenuItem[]) => items.map((i) => ("label" in i ? i.label : i.kind));
const item = (items: MenuItem[], label: string) =>
  items.find((i): i is Extract<MenuItem, { run?: unknown }> => "run" in i && i.label === label)!;
const run = (items: MenuItem[], label: string) => act(() => void item(items, label).run!());

afterEach(() => {
  useUsages.setState({ tabs: [], active: null });
  contextMenu.mockClear();
  openCodeLocation.mockClear();
});

let searchId = 0;

describe("Find Usages row context menu", () => {
  function show() {
    // A fresh search id per test: exclusions are kept per search.
    const id = ++searchId;
    useUsages.setState({ tabs: [{ ...SEARCH, id }], active: id });
    render(<UsagesView />);
  }

  it("offers Jump to Source on a usage and opens it focused", () => {
    show();
    const items = menuFor(screen.getByRole("treeitem", { name: "12return total;" }));
    expect(labels(items)).toEqual(["Jump to Source", "separator", "Exclude"]);
    expect(item(items, "Jump to Source")).toMatchObject({ shortcut: "F4", icon: "edit-source" });
    run(items, "Jump to Source");
    expect(openCodeLocation).toHaveBeenCalledWith("/p/src/cart.ts", { line: 11, col: 11 }, { focus: true });
  });

  it("opens a file row's first usage", () => {
    show();
    const items = menuFor(screen.getByRole("treeitem", { name: /^main\.ts/ }));
    expect(labels(items)).toEqual(["Jump to Source", "separator", "Exclude"]);
    run(items, "Jump to Source");
    expect(openCodeLocation).toHaveBeenCalledWith("/p/main.ts", { line: 0, col: 6 }, { focus: true });
  });

  it("has no Jump to Source on the summary row, which has no single source", () => {
    show();
    const items = menuFor(screen.getByRole("treeitem", { name: /^Found usages/ }));
    expect(labels(items)).toEqual(["Exclude"]);
    expect(openCodeLocation).not.toHaveBeenCalled();
  });

  it("skips a file's excluded usages, and F4 on the row does the same as the menu", () => {
    show();
    const file = () => screen.getByRole("treeitem", { name: /^cart\.ts/ });
    run(menuFor(screen.getByRole("treeitem", { name: "4total = 0;" })), "Exclude");
    run(menuFor(file()), "Jump to Source");
    expect(openCodeLocation).toHaveBeenLastCalledWith("/p/src/cart.ts", { line: 11, col: 11 }, { focus: true });
    openCodeLocation.mockClear();
    fireEvent.mouseDown(file());
    fireEvent.keyDown(screen.getByRole("tree", { name: "Usages" }), { key: "F4" });
    expect(openCodeLocation).toHaveBeenCalledWith("/p/src/cart.ts", { line: 11, col: 11 }, { focus: true });
    expect(file()).toHaveAttribute("aria-expanded", "true");
  });

  it("opens a usage with F4", () => {
    show();
    fireEvent.mouseDown(screen.getByRole("treeitem", { name: "1print(total)" }));
    fireEvent.keyDown(screen.getByRole("tree", { name: "Usages" }), { key: "F4" });
    expect(openCodeLocation).toHaveBeenCalledWith("/p/main.ts", { line: 0, col: 6 }, { focus: true });
  });

  it("keeps Exclude working next to it", () => {
    show();
    const row = () => screen.getByRole("treeitem", { name: "4total = 0;" });
    run(menuFor(row()), "Exclude");
    expect(labels(menuFor(row()))).toEqual(["Jump to Source", "separator", "Include"]);
    expect(openCodeLocation).not.toHaveBeenCalled();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { HierarchyItem } from "@/bindings";
import type { LazyComponent } from "@/ui/lazy";

const save = vi.fn(async (_options?: unknown): Promise<string | null> => "/tmp/hierarchy.txt");
const writeDesktopText = vi.fn(async (_path: string, _text: string) => {});
const notify = vi.fn();
vi.mock(import("@/platform/dialog"), async (importOriginal) => ({ ...(await importOriginal()), save }));
vi.mock(import("@/platform/desktopFiles"), async (importOriginal) => ({
  ...(await importOriginal()),
  writeDesktopText,
}));
vi.mock(import("@/workbench/contributions"), async (importOriginal) => ({
  ...(await importOriginal()),
  notifications: () => ({ notify }) as never,
}));
// Rows load the level below them ahead: here no such request ever answers.
vi.mock(import("./ipc"), async (importOriginal) => ({
  ...(await importOriginal()),
  withDocument: () => new Promise<never>(() => {}),
}));
// Every row is on screen.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 22,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 22 })),
    measureElement: () => {},
    measure: () => {},
    scrollToIndex: () => {},
  }),
}));

const { HierarchyView, useHierarchyOptions } = await import("./HierarchyView");
const { canExportHierarchy, childId, resetHierarchy, ROOT_ID, useHierarchy } = await import("./hierarchy");
const { exportHierarchyToTextFile, hierarchyReportText } = await import("./hierarchyExport");
const { setHierarchyScope } = await import("./hierarchyScope");
const { useProject } = await import("@/platform/project");

const at = (line: number, col = 0) => ({ start: { line, col }, end: { line, col: col + 4 } });
const item = (name: string, line: number, over: Partial<HierarchyItem> = {}): HierarchyItem => ({
  name,
  kind: "method",
  detail: "com.shop.Cart",
  path: "/p/src/Cart.java",
  range: at(line),
  selectionRange: at(line),
  fromRanges: [at(line + 1)],
  ...over,
});
const node = (parent: string, i: HierarchyItem, recursion?: boolean) => ({
  id: childId(parent, i),
  item: i,
  ...(recursion && { recursion }),
});

const checkout = node(ROOT_ID, item("checkout", 9, { fromRanges: [at(10), at(11)] }));
const audit = node(ROOT_ID, item("audit", 4, { path: "/lib/Audit.java", detail: null }));
const main = node(checkout.id, item("main", 0, { path: "/p/src/Main.java" }));
const again = node(checkout.id, item("total", 20), true);
const hidden = node(audit.id, item("hidden", 1));

type State = Partial<ReturnType<typeof useHierarchy.getState>>;
/** Callers of `total`: checkout is expanded, audit is loaded but collapsed. */
function show(over: State = {}) {
  useHierarchy.setState((s) => ({
    mode: "call",
    direction: "incoming",
    root: { name: "total", path: "/p/src/Cart.java", line: 20, col: 0 },
    children: new Map([
      [ROOT_ID, [checkout, audit]],
      [checkout.id, [main, again]],
      [audit.id, [hidden]],
    ]),
    expanded: [ROOT_ID, checkout.id],
    failed: new Set<string>(),
    notes: new Map<string, string>(),
    presence: new Map(),
    loading: false,
    expandingAll: false,
    generation: s.generation + 1,
    ...over,
  }));
}

/** The rows on screen, without the spaces the layout stands for. */
const shownRows = () => screen.getAllByRole("treeitem").map((row) => (row.textContent ?? "").replace(/\s/g, ""));
const exportedRows = () =>
  hierarchyReportText()
    .trimEnd()
    .split("\n")
    .slice(1)
    .map((line) => line.replace(/\s/g, ""));

beforeEach(() => useProject.setState({ project: { root: "/p" } as never }));

afterEach(() => {
  cleanup();
  resetHierarchy();
  setHierarchyScope("/p", "all");
  useHierarchyOptions.setState({ sortAlphabetically: false });
  useProject.setState({ project: null });
  save.mockClear();
  writeDesktopText.mockReset();
  notify.mockClear();
});

describe("hierarchyReportText", () => {
  it("writes the title and the expanded rows, indented by level, with 1-based lines", () => {
    show();
    expect(hierarchyReportText()).toBe(
      [
        "Callers of total",
        "total  Cart.java:21",
        "    checkout  (2 calls)  com.shop.Cart  Cart.java:10",
        "        main  com.shop.Cart  Main.java:1",
        "        total  recursive  com.shop.Cart  Cart.java:21",
        "    audit  Audit.java:5",
        "",
      ].join("\n"),
    );
  });

  it("leaves out the rows below a collapsed one, even when they are expanded themselves", () => {
    show({ expanded: [checkout.id] });
    expect(hierarchyReportText()).toBe("Callers of total\ntotal  Cart.java:21\n");
  });

  it("follows Sort Alphabetically and the scope", () => {
    show();
    useHierarchyOptions.setState({ sortAlphabetically: true });
    const names = () =>
      hierarchyReportText()
        .split("\n")
        .slice(2, -1)
        .map((line) => line.trim().split("  ")[0]);
    expect(names()).toEqual(["audit", "checkout", "main", "total"]);
    setHierarchyScope("/p", "currentFile");
    expect(names()).toEqual(["checkout", "total"]);
  });

  it("says when nothing was found, and when the scope hides everything", () => {
    show({ children: new Map([[ROOT_ID, []]]) });
    expect(hierarchyReportText()).toBe("Callers of total\ntotal  — no callers found  Cart.java:21\n");
    show({ children: new Map([[ROOT_ID, [audit]]]) });
    setHierarchyScope("/p", "currentFile");
    expect(hierarchyReportText()).toBe("Callers of total\ntotal  — none in Current File  Cart.java:21\n");
  });

  it("keeps the note that callers may be missing", () => {
    show({ notes: new Map([[ROOT_ID, "Still indexing"]]), expanded: [] });
    expect(hierarchyReportText().split("\n")[0]).toBe("Callers of total  Still indexing");
  });

  it("marks an expanded level that is still loading", () => {
    show({ expanded: [ROOT_ID, checkout.id, main.id] });
    expect(hierarchyReportText()).toContain("        main  com.shop.Cart  Main.java:1\n            Loading…\n");
  });

  it("keeps a row on one line when the server's detail spans several", () => {
    const generic = node(ROOT_ID, item("add", 3, { detail: "fn add<T>(x: T)\nwhere\n    T: Item" }));
    show({ children: new Map([[ROOT_ID, [generic]]]) });
    expect(hierarchyReportText().split("\n").slice(2)).toEqual([
      "    add  fn add<T>(x: T) where T: Item  Cart.java:4",
      "",
    ]);
  });

  it.each<[string, State]>([
    ["a call hierarchy", {}],
    ["failed levels and notes", { failed: new Set([main.id]), notes: new Map([[audit.id, "Still indexing"]]) }],
    ["a failed root", { failed: new Set([ROOT_ID]), children: new Map() }],
    ["an empty root", { children: new Map([[ROOT_ID, []]]) }],
    [
      "a method hierarchy",
      {
        mode: "method",
        direction: "outgoing",
        root: { name: "Cart", path: "/p/src/Cart.java", line: 2, col: 0, detail: "com.shop", method: "total()" },
        presence: new Map([
          [checkout.id, "defines"],
          [audit.id, "absent"],
        ]),
      },
    ],
  ])("writes the text of the rows on screen: %s", (_name, state) => {
    show(state);
    render(<HierarchyView />);
    expect(exportedRows()).toEqual(shownRows());
  });
});

describe("exportHierarchyToTextFile", () => {
  it("saves to the picked file, named after the tab without characters a file name can't have", async () => {
    show({ mode: "type", root: { name: "Box<T>", path: "/p/src/Box.java", line: 0, col: 0 } });
    await exportHierarchyToTextFile();
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultPath: "Supertypes of Box_T_.txt",
        filters: [{ name: "Text file", extensions: ["txt"] }],
      }),
    );
    expect(writeDesktopText).toHaveBeenCalledWith("/tmp/hierarchy.txt", hierarchyReportText());
    expect(notify).not.toHaveBeenCalled();
  });

  it("writes nothing when the dialog is cancelled", async () => {
    show();
    save.mockResolvedValueOnce(null);
    await exportHierarchyToTextFile();
    expect(writeDesktopText).not.toHaveBeenCalled();
  });

  it("reports a failed write", async () => {
    show();
    writeDesktopText.mockRejectedValueOnce(new Error("disk full"));
    await exportHierarchyToTextFile();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Cannot export the hierarchy", body: "disk full" }),
    );
  });

  it.each<[string, State]>([
    ["without a hierarchy", { root: null }],
    ["while the first level loads", { loading: true }],
    ["before the first level is asked for", { children: new Map() }],
    ["while Expand All loads", { expandingAll: true }],
  ])("is unavailable %s", async (_name, state) => {
    show(state);
    expect(canExportHierarchy()).toBe(false);
    await exportHierarchyToTextFile();
    expect(save).not.toHaveBeenCalled();
  });

  it("is available when the first level failed to load", () => {
    show({ children: new Map(), failed: new Set([ROOT_ID]) });
    expect(canExportHierarchy()).toBe(true);
  });
});

/** What opening the tool window does first. */
const preloadHierarchy = async () => {
  const { useContributions } = await import("@/workbench/contributions");
  const window = useContributions.getState().toolWindows.get("hierarchy")!;
  await (window.component as LazyComponent<{ id: string }>).preload();
};

it("has a toolbar button that runs the action, disabled while the hierarchy loads", async () => {
  const { activate } = await import("./index");
  const { setContext } = await import("@/platform/context");
  const dispose = activate();
  await preloadHierarchy();
  setContext("projectOpen", true);
  setContext("activeToolWindow", "hierarchy");
  show({ loading: true });
  render(<HierarchyView />);
  const button = screen.getByRole("button", { name: "Export to Text File…" });
  expect(button).toBeDisabled();
  act(() => show());
  expect(button).toBeEnabled();
  fireEvent.click(button);
  await vi.waitFor(() => expect(writeDesktopText).toHaveBeenCalledTimes(1));
  dispose();
  setContext("projectOpen", false);
  setContext("activeToolWindow", null);
});

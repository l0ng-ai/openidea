import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { Profile, ProfileMode } from "@/platform/ipc";
import { useI18n } from "@/platform/i18n";
import { ProfilerTabs, ProfilerView } from "./ProfilerView";
import { addSnapshot, resetProfiler, setSnapshotThread, useProfiler } from "./store";
import { hideContextMenu, useContextMenuStore } from "@/ui";

// The method list is virtualized; jsdom has no layout, so render its rows as the real window would.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 22,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        start: 24 + index * 22,
        end: 24 + (index + 1) * 22,
        key: index,
      })),
    scrollToIndex: () => {},
    measure: () => {},
  }),
}));

// all → Main.run → byte[] (the allocated type)
function profile(mode: ProfileMode, total: number): Profile {
  const unit = mode === "cpu" ? "ms" : mode === "allocations" ? "bytes" : "samples";
  const leaf = mode === "cpu" ? "Main.work" : "byte[]";
  return {
    profiler: "async-profiler",
    unit,
    mode,
    total,
    frames: [
      { name: "all", file: null, line: null, kind: "code" },
      { name: "Main.run", file: "/p/Main.java", line: 3, kind: "code" },
      { name: leaf, file: null, line: null, kind: mode === "cpu" ? "code" : "allocatedType" },
    ],
    nodes: [
      { frame: 0, total, selfWeight: 0, children: [1] },
      { frame: 1, total, selfWeight: 0, children: [2] },
      { frame: 2, total, selfWeight: total, children: [] },
    ],
    methods: [{ frame: 2, selfWeight: total, total, calls: null, primitiveCalls: null }],
    calls: [],
    threads: [],
  };
}

beforeEach(() => {
  resetProfiler();
  useProfiler.setState({ tab: "flame" });
});
afterEach(() => {
  useI18n.setState({ texts: {} });
  act(() => hideContextMenu());
});

// all → Main.run → (Main.parse, Main.work → Main.sum)
function branchy(): Profile {
  const code = (name: string) => ({ name, file: null, line: null, kind: "code" as const });
  return {
    ...profile("cpu", 100),
    frames: [code("all"), code("Main.run"), code("Main.parse"), code("Main.work"), code("Main.sum")],
    nodes: [
      { frame: 0, total: 100, selfWeight: 0, children: [1] },
      { frame: 1, total: 100, selfWeight: 0, children: [2, 3] },
      { frame: 2, total: 70, selfWeight: 70, children: [] },
      { frame: 3, total: 30, selfWeight: 0, children: [4] },
      { frame: 4, total: 30, selfWeight: 30, children: [] },
    ],
  };
}

/** Right-clicks the call tree row of `name` and runs its context menu item `label`. */
function runRowMenu(name: string, label: string) {
  fireEvent.contextMenu(screen.getByText(name));
  const items = useContextMenuStore.getState().menu?.items ?? [];
  const item = items.find((x) => "label" in x && x.label === label);
  expect(item, `no "${label}" in the menu of ${name}`).toBeDefined();
  act(() => (item as { run: () => void }).run());
}

describe("ProfilerView", () => {
  it("allocation profile shows bytes and marks type frames", () => {
    addSnapshot("App", profile("allocations", 640_000_000));
    useProfiler.setState({ tab: "tree" });
    render(<ProfilerView />);

    const row = screen.getByText("byte[]").parentElement!;
    expect(within(row).getByText("allocated")).toBeInTheDocument();
    expect(within(row).getByText(/610\.4 MB/)).toBeInTheDocument();
    // The ordinary frame above it carries no mark.
    expect(within(screen.getByText("Main.run").parentElement!).queryByText("allocated")).toBeNull();
    expect(screen.getByText("async-profiler · 610.4 MB allocated")).toBeInTheDocument();
  });

  it("moves through the flame graph and zooms with the keyboard", () => {
    addSnapshot("App", profile("cpu", 100));
    render(<ProfilerView />);
    const graph = screen.getByRole("tree", { name: "Flame graph" });
    expect(graph.tabIndex).toBe(0);
    const current = () =>
      document.getElementById(graph.getAttribute("aria-activedescendant")!)?.getAttribute("aria-label");
    expect(current()).toBe("all (100 ms)");
    fireEvent.keyDown(graph, { key: "ArrowUp" });
    expect(current()).toBe("Main.run");
    fireEvent.keyDown(graph, { key: "Enter" });
    expect(screen.getByText("Zoomed into Main.run")).toBeInTheDocument();
    fireEvent.keyDown(graph, { key: "ArrowUp" });
    expect(current()).toBe("Main.work");
    fireEvent.keyDown(graph, { key: "ArrowDown" });
    expect(current()).toBe("Main.run");
    fireEvent.keyDown(graph, { key: "Escape" });
    expect(screen.queryByText("Zoomed into Main.run")).toBeNull();
  });

  it("marks the allocated type in the flame graph and the method list", () => {
    addSnapshot("App", profile("allocations", 640_000_000));
    const flame = render(<ProfilerView />);
    expect(flame.getByRole("treeitem", { name: "byte[]" }).getAttribute("title")).toMatch(/^Allocated type\nbyte\[\]/);
    expect(flame.getByRole("treeitem", { name: "Main.run" }).getAttribute("title")).not.toMatch(/^Allocated type/);
    flame.unmount();

    useProfiler.setState({ tab: "methods" });
    render(<ProfilerView />);
    expect(within(screen.getByText("byte[]").parentElement!).getByText("allocated")).toBeInTheDocument();
  });

  it("summarises live objects with the sample size, singular and plural", () => {
    addSnapshot("App", profile("liveObjects", 184));
    const many = render(<ProfilerView />);
    expect(many.getByText("async-profiler · 184 live samples (≈ 512 KB each)")).toBeInTheDocument();
    many.unmount();

    resetProfiler();
    addSnapshot("App", profile("liveObjects", 1));
    render(<ProfilerView />);
    expect(screen.getByText("async-profiler · 1 live sample (≈ 512 KB)")).toBeInTheDocument();
  });

  it("notice is shown above the views", () => {
    addSnapshot("App", profile("liveObjects", 5), "Live objects may be stale.");
    render(<ProfilerView />);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Live objects may be stale.");
    expect(status.compareDocumentPosition(screen.getByRole("tree", { name: "Flame graph" }))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("shows the notice in the active locale", () => {
    useI18n.setState({ texts: { "Live objects may be stale.": "存活对象可能已过期。" } });
    addSnapshot("App", profile("liveObjects", 5), "Live objects may be stale.");
    render(<ProfilerView />);
    expect(screen.getByRole("status")).toHaveTextContent("存活对象可能已过期。");
  });

  it("shows no status line without a notice", () => {
    addSnapshot("App", profile("allocations", 10));
    render(<ProfilerView />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("cpu profile looks as before", () => {
    addSnapshot("App", profile("cpu", 120));
    useProfiler.setState({ tab: "tree" });
    render(<ProfilerView />);
    expect(screen.queryByText("allocated")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("async-profiler · 120 ms")).toBeInTheDocument();
  });

  it("names allocation snapshots in the tab strip", () => {
    addSnapshot("App", profile("cpu", 120));
    addSnapshot("App", profile("allocations", 10));
    addSnapshot("App", profile("liveObjects", 10));
    render(<ProfilerTabs />);
    const labels = screen.getAllByRole("tab").map((t) => t.textContent);
    expect(labels).toEqual(["App · Live Objects", "App · Allocations", "App"]);
  });

  it("lists call counts and the callers and callees of the selected method", () => {
    const cpu = profile("cpu", 100);
    addSnapshot("work.pstats", {
      ...cpu,
      profiler: "cProfile",
      methods: [
        { frame: 1, selfWeight: 0, total: 100, calls: 1, primitiveCalls: 1 },
        { frame: 2, selfWeight: 100, total: 100, calls: 8361, primitiveCalls: 1 },
      ],
      calls: [{ caller: 1, callee: 2, selfWeight: 100, total: 100, calls: 1, primitiveCalls: 1 }],
    });
    useProfiler.setState({ tab: "methods" });
    render(<ProfilerView />);
    const list = screen.getByRole("table", { name: "Method list" });
    expect(within(list).getByRole("columnheader", { name: "Calls" })).toBeInTheDocument();
    expect(within(list).getByText("8,361/1")).toBeInTheDocument();
    expect(screen.queryByRole("table", { name: "Callers" })).toBeNull();

    fireEvent.click(within(list).getByText("Main.work"));
    const callers = screen.getByRole("table", { name: "Callers" });
    expect(within(callers).getByText("Main.run")).toBeInTheDocument();
    expect(within(screen.getByRole("table", { name: "Callees" })).getByText("None")).toBeInTheDocument();

    // A caller selects that method in the list.
    fireEvent.click(within(callers).getByText("Main.run"));
    expect(within(list).getByText("Main.run").closest("tr")).toHaveAttribute("aria-selected", "true");
    expect(within(screen.getByRole("table", { name: "Callees" })).getByText("Main.work")).toBeInTheDocument();
  });

  it("shows no call counts for a sampled profile", () => {
    addSnapshot("App", profile("cpu", 100));
    useProfiler.setState({ tab: "methods" });
    render(<ProfilerView />);
    expect(screen.queryByRole("columnheader", { name: "Calls" })).toBeNull();
  });

  it("filters the method list from the Search frames box and keeps the sort order", () => {
    const code = (name: string) => ({ name, file: null, line: null, kind: "code" as const });
    addSnapshot("work.pstats", {
      ...profile("cpu", 200),
      profiler: "cProfile",
      frames: [code("all"), code("parse"), code("work"), code("sum"), code("run")],
      nodes: [
        { frame: 0, total: 200, selfWeight: 0, children: [1] },
        { frame: 1, total: 200, selfWeight: 0, children: [] },
      ],
      methods: [
        // Backend order: heaviest self weight first.
        { frame: 1, selfWeight: 50, total: 20, calls: 1, primitiveCalls: 1 },
        { frame: 2, selfWeight: 30, total: 90, calls: 5, primitiveCalls: 5 },
        { frame: 3, selfWeight: 15, total: 40, calls: 10, primitiveCalls: 10 },
        { frame: 4, selfWeight: 5, total: 100, calls: 2, primitiveCalls: 2 },
      ],
    });
    useProfiler.setState({ tab: "methods" });
    render(<ProfilerView />);
    const list = screen.getByRole("table", { name: "Method list" });
    const rows = () =>
      Array.from(list.querySelectorAll("tbody tr[id^='method-']")).map(
        (row) => row.querySelector("td span")!.textContent,
      );
    const search = screen.getByRole("textbox", { name: "Search frames" });
    const sortBy = (label: string) => fireEvent.click(within(list).getByRole("button", { name: label }));

    expect(rows()).toEqual(["parse", "work", "sum", "run"]);
    sortBy("Total");
    expect(rows()).toEqual(["run", "work", "sum", "parse"]);
    sortBy("Method");
    expect(rows()).toEqual(["parse", "run", "sum", "work"]);

    // Typing filters the pre-sorted list without changing its order.
    fireEvent.change(search, { target: { value: "R" } });
    expect(rows()).toEqual(["parse", "run", "work"]);
    sortBy("Self");
    expect(rows()).toEqual(["parse", "work", "run"]);
    sortBy("Total");
    expect(rows()).toEqual(["run", "work", "parse"]);
    sortBy("Method");
    expect(rows()).toEqual(["parse", "run", "work"]);

    // Clearing the search restores every method.
    fireEvent.change(search, { target: { value: "" } });
    expect(rows()).toEqual(["parse", "run", "sum", "work"]);
  });

  it("lists the threads of a yappi run, merged first", async () => {
    const cpu = profile("cpu", 100);
    const threads = [
      { id: 0, name: "MainThread", total: 0.1 },
      { id: 1, name: "worker", total: 0.05 },
    ];
    const spec = {
      kind: "pythonRun" as const,
      profiler: "yappi",
      dir: "/o",
      root: "/p",
      thread: null,
    };
    addSnapshot("run", { ...cpu, profiler: "yappi", threads }, null, undefined, spec);
    render(<ProfilerView />);
    fireEvent.click(screen.getByRole("button", { name: "Thread" }));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
      "All threads merged",
      "MainThread (100 ms)",
      "worker (50.0 ms)",
    ]);
  });

  it("offers no thread selector for a single thread", () => {
    addSnapshot(
      "run",
      {
        ...profile("cpu", 100),
        threads: [{ id: 0, name: "MainThread", total: 0.1 }],
      },
      null,
      undefined,
      {
        kind: "pythonRun",
        profiler: "yappi",
        dir: "/o",
        root: "/p",
        thread: null,
      },
    );
    render(<ProfilerView />);
    expect(screen.queryByRole("button", { name: "Thread" })).toBeNull();
  });

  it("focuses the call tree on a subtree and resets it", () => {
    addSnapshot("App", branchy());
    useProfiler.setState({ tab: "tree" });
    render(<ProfilerView />);
    // The hottest path is expanded: Main.run shows both callees, Main.work stays collapsed.
    expect(screen.getByText("Main.parse")).toBeInTheDocument();
    expect(screen.queryByText("Main.sum")).toBeNull();

    runRowMenu("Main.work", "Focus on Subtree");
    expect(screen.getByText("Focused on Main.work")).toBeInTheDocument();
    const tree = screen.getByRole("tree", { name: "Call tree" });
    expect(within(tree).queryByText("Main.run")).toBeNull();
    expect(within(tree).queryByText("Main.parse")).toBeNull();
    // The focused node opens on its own hottest path; shares stay of the whole profile.
    expect(within(tree).getByText("Main.sum")).toBeInTheDocument();
    expect(within(tree).getAllByText("30%")).toHaveLength(2);

    // Focusing again inside the focused subtree narrows it further.
    runRowMenu("Main.sum", "Focus on Subtree");
    expect(screen.getByText("Focused on Main.sum")).toBeInTheDocument();
    expect(within(tree).queryByText("Main.work")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Reset Focus" }));
    expect(screen.queryByText(/^Focused on/)).toBeNull();
    expect(within(tree).getByText("Main.run")).toBeInTheDocument();
    expect(within(tree).getByText("Main.parse")).toBeInTheDocument();
    // What was expanded while focused stays expanded.
    expect(within(tree).getByText("Main.sum")).toBeInTheDocument();
  });

  it("drops the focus when another thread's profile replaces the snapshot's", () => {
    const snapshot = addSnapshot("App", branchy());
    useProfiler.setState({ tab: "tree" });
    render(<ProfilerView />);
    runRowMenu("Main.work", "Focus on Subtree");
    expect(screen.getByText("Focused on Main.work")).toBeInTheDocument();

    // Another thread: node 3 is now a different frame, so the old focus must not carry over.
    act(() => setSnapshotThread(snapshot.id, profile("cpu", 50), 1));
    expect(screen.queryByText(/^Focused on/)).toBeNull();
    expect(screen.getByText("Main.run")).toBeInTheDocument();
  });
});

import { afterEach, describe, expect, it } from "vitest";
import {
  adjacentPane,
  initialTabsState,
  movePaneToEdge,
  openTab,
  paneIds,
  rotateSplit,
  splitPane,
  swapPane,
  type LayoutNode,
} from "./model/tabs";
import { equalizeSplits, maximizeSplitAxis, registerSplit, resizeSplit } from "./splitSizes";
import { EditorController, useTabs } from "./controller";
import { createMemoryBackend } from "./backend";

const file = (p: string) => ({ kind: "file" as const, key: p, path: p });
const seed = (p: string) => {
  const init = initialTabsState();
  return openTab(init, init.activePane, file(p)).state;
};

describe("split layout navigation and rearrangement", () => {
  it("finds adjacent panes across nested row/column splits", () => {
    // [ a | [ b / c ] ]
    let s = seed("/a.ts");
    const a = s.activePane;
    const right = splitPane(s, a, "row");
    s = right.state;
    const b = right.paneId;
    const bottom = splitPane(s, b, "column");
    s = bottom.state;
    const c = bottom.paneId;

    expect(adjacentPane(s.layout, a, "right")).toBe(b);
    expect(adjacentPane(s.layout, a, "left")).toBeNull();
    expect(adjacentPane(s.layout, b, "left")).toBe(a);
    expect(adjacentPane(s.layout, c, "left")).toBe(a);
    expect(adjacentPane(s.layout, b, "bottom")).toBe(c);
    expect(adjacentPane(s.layout, c, "top")).toBe(b);
    expect(adjacentPane(s.layout, c, "bottom")).toBeNull();
  });

  it("swaps and rotates sibling panes inside a split", () => {
    let s = seed("/a.ts");
    const a = s.activePane;
    const r1 = splitPane(s, a, "row");
    s = r1.state;
    const b = r1.paneId;
    const r2 = splitPane(s, b, "row");
    s = r2.state;
    const c = r2.paneId;
    expect(paneIds(s)).toEqual([a, b, c]);

    s = swapPane(s, a);
    expect(paneIds(s)).toEqual([b, a, c]);
    // Swapping the last pane exchanges it with the previous one.
    s = swapPane(s, c);
    expect(paneIds(s)).toEqual([b, c, a]);

    s = rotateSplit(s, b, 1);
    expect(paneIds(s)).toEqual([a, b, c]);
    s = rotateSplit(s, b, -1);
    expect(paneIds(s)).toEqual([b, c, a]);
  });

  it("moves a pane to any outer edge of the editor area", () => {
    let s = seed("/a.ts");
    const a = s.activePane;
    const r1 = splitPane(s, a, "column");
    s = r1.state;
    const b = r1.paneId;
    // Currently column [a, b]; move b to far left -> row [b, a].
    s = movePaneToEdge(s, b, "left");
    expect(s.layout.kind).toBe("split");
    if (s.layout.kind === "split") {
      expect(s.layout.dir).toBe("row");
      expect(s.layout.children.map((c) => (c.kind === "pane" ? c.paneId : c.id))).toEqual([b, a]);
    }
    expect(s.activePane).toBe(b);

    // Move b to bottom -> column [a, b].
    s = movePaneToEdge(s, b, "bottom");
    if (s.layout.kind === "split") {
      expect(s.layout.dir).toBe("column");
      expect(s.layout.children.map((c) => (c.kind === "pane" ? c.paneId : c.id))).toEqual([a, b]);
    }
  });
});

describe("splitSizes resize, maximize axis, and equalize", () => {
  const disposers: Array<() => void> = [];
  afterEach(() => {
    while (disposers.length) disposers.pop()!();
  });

  function mockSplit(id: string, initial: Record<string, number>, totalPx = 1000) {
    let cur = { ...initial };
    disposers.push(
      registerSplit(id, {
        getLayout: () => ({ ...cur }),
        setLayout: (next) => {
          cur = { ...next };
        },
        size: (childId) => ((cur[childId] ?? 0) / 100) * totalPx,
      }),
    );
    return () => cur;
  }

  it("resizes along the matching axis, maximizes one axis, and equalizes all splits", () => {
    const layout: LayoutNode = {
      kind: "split",
      id: "row1",
      dir: "row",
      children: [
        { kind: "pane", paneId: "p1" },
        {
          kind: "split",
          id: "col1",
          dir: "column",
          children: [
            { kind: "pane", paneId: "p2" },
            { kind: "pane", paneId: "p3" },
          ],
        },
      ],
    };
    const row = mockSplit("row1", { p1: 50, col1: 50 });
    const col = mockSplit("col1", { p2: 50, p3: 50 });

    expect(resizeSplit(layout, "p2", "row", 10)).toBe(true);
    expect(row()).toEqual({ p1: 40, col1: 60 });
    expect(col()).toEqual({ p2: 50, p3: 50 });

    expect(resizeSplit(layout, "p2", "column", -15)).toBe(true);
    expect(col()).toEqual({ p2: 35, p3: 65 });

    expect(maximizeSplitAxis(layout, "p2", "column")).toBe(true);
    expect(col()).toEqual({ p2: 100, p3: 0 });
    expect(row()).toEqual({ p1: 40, col1: 60 });

    expect(equalizeSplits(layout)).toBe(true);
    expect(row()).toEqual({ p1: 50, col1: 50 });
    expect(col()).toEqual({ p2: 50, p3: 50 });
  });
});

describe("EditorController split navigation", () => {
  it("tracks previous split and focuses adjacent / edge panes", () => {
    const ctrl = new EditorController(createMemoryBackend({ "/a.ts": "hello" }));
    let s = seed("/a.ts");
    const p1 = s.activePane;
    const r1 = splitPane(s, p1, "row");
    s = r1.state;
    const p2 = r1.paneId;
    const r2 = splitPane(s, p2, "row");
    s = r2.state;
    const p3 = r2.paneId;
    useTabs.setState(s, true);

    expect(useTabs.getState().activePane).toBe(p3);
    ctrl.focusAdjacentSplitter("left", 2);
    expect(useTabs.getState().activePane).toBe(p1);

    ctrl.focusPreviousSplitter();
    expect(useTabs.getState().activePane).toBe(p3);

    ctrl.focusEdgeSplitter("first");
    expect(useTabs.getState().activePane).toBe(p1);

    ctrl.focusEdgeSplitter("last");
    expect(useTabs.getState().activePane).toBe(p3);
  });
});

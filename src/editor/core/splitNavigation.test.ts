import { afterEach, describe, expect, it } from "vitest";
import {
  adjacentPane,
  initialTabsState,
  movePaneToEdge,
  openTab,
  paneIds,
  rotateSplit,
  spatialAdjacentPane,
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

  it("resolves spatially adjacent panes in 2x2 and resized nested layouts for beside placements", () => {
    // 2x2 grid: row(column(a, b2), column(c2, d2)) -> lower-left b2 crosses right to lower-right d2
    let g = seed("/a.ts");
    const ga = g.activePane;
    const gRight = splitPane(g, ga, "row");
    g = gRight.state;
    const gc = gRight.paneId;
    const gLeftBot = splitPane(g, ga, "column");
    g = gLeftBot.state;
    const gb = gLeftBot.paneId;
    const gRightBot = splitPane(g, gc, "column");
    g = gRightBot.state;
    const gd = gRightBot.paneId;

    expect(spatialAdjacentPane(g.layout, ga, "right")).toBe(gc);
    expect(spatialAdjacentPane(g.layout, gb, "right")).toBe(gd);
    expect(spatialAdjacentPane(g.layout, gc, "left")).toBe(ga);
    expect(spatialAdjacentPane(g.layout, gd, "left")).toBe(gb);

    // 2x2 grid: column(row(a, b), row(c, d)) -> upper-right b crosses bottom to lower-right d
    let v = seed("/a.ts");
    const va = v.activePane;
    const vBot = splitPane(v, va, "column");
    v = vBot.state;
    const vc = vBot.paneId;
    const vTopRight = splitPane(v, va, "row");
    v = vTopRight.state;
    const vb = vTopRight.paneId;
    const vBotRight = splitPane(v, vc, "row");
    v = vBotRight.state;
    const vd = vBotRight.paneId;

    expect(spatialAdjacentPane(v.layout, va, "bottom")).toBe(vc);
    expect(spatialAdjacentPane(v.layout, vb, "bottom")).toBe(vd);
    expect(spatialAdjacentPane(v.layout, vc, "top")).toBe(va);
    expect(spatialAdjacentPane(v.layout, vd, "top")).toBe(vb);

    // Resized nested layout: row(column(A, B, C) [40/20/40], column(D, E) [20/80])
    // B sits at [40%, 60%], which shares its right edge exclusively with E ([20%, 100%]).
    let r = seed("/a.ts");
    const ra = r.activePane;
    const rRight = splitPane(r, ra, "row");
    r = rRight.state;
    const rd = rRight.paneId;
    const rB = splitPane(r, ra, "column");
    r = rB.state;
    const rb = rB.paneId;
    const rC = splitPane(r, rb, "column");
    r = rC.state;
    const rc = rC.paneId;
    const rE = splitPane(r, rd, "column");
    r = rE.state;
    const re = rE.paneId;
    if (r.layout.kind !== "split") throw new Error("expected root split");
    const leftSplit = r.layout.children[0]!;
    const rightSplit = r.layout.children[1]!;
    if (leftSplit.kind !== "split" || rightSplit.kind !== "split") throw new Error("expected nested splits");
    const sizes = {
      [leftSplit.id]: { [ra]: 40, [rb]: 20, [rc]: 40 },
      [rightSplit.id]: { [rd]: 20, [re]: 80 },
    };
    expect(spatialAdjacentPane(r.layout, ra, "right", sizes)).toBe(rd);
    expect(spatialAdjacentPane(r.layout, rb, "right", sizes)).toBe(re);
    expect(spatialAdjacentPane(r.layout, rc, "right", sizes)).toBe(re);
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

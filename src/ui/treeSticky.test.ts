import { describe, expect, it } from "vitest";
import {
  NO_STICKY,
  computeStickyRows,
  sameStickyState,
  stickyScrollTarget,
  uncoveredScrollTarget,
  type StickyGeometry,
  type StickyRowInfo,
} from "./treeSticky";

type Spec = [key: string, depth: number, loading?: true][];

function tree(spec: Spec): { rows: StickyRowInfo[]; indexOfKey: Map<string, number> } {
  const rows: StickyRowInfo[] = [];
  const indexOfKey = new Map<string, number>();
  const lastKeyAtDepth: string[] = [];
  spec.forEach(([key, depth, loading], index) => {
    lastKeyAtDepth[depth] = key;
    rows.push({ key, depth, parentKey: depth === 0 ? null : (lastKeyAtDepth[depth - 1] ?? null), loading });
    indexOfKey.set(key, index);
  });
  return { rows, indexOfKey };
}

function numbered(prefix: string, count: number, depth: number): Spec {
  return Array.from({ length: count }, (_, index) => [`${prefix}${index + 1}`, depth]);
}

const geometry: Omit<StickyGeometry, "scrollOffset"> = { rowHeight: 24, padY: 4, viewportHeight: 600, maxRows: 5 };

const T1 = tree([
  ["root", 0],
  ["src", 1],
  ["a.ts", 2],
  ["b.ts", 2],
  ["c.ts", 2],
  ["test", 1],
  ["t1.ts", 2],
  ["t2.ts", 2],
  ["readme", 1],
]);

const T2 = tree([["root", 0], ["a", 1], ["b", 2], ["c", 3], ...numbered("f", 20, 4)]);

const ROOTS = tree([
  ["r1", 0],
  ["a1", 1],
  ["b1", 1],
  ["r2", 0],
  ["c", 1],
  ["d", 1],
]);

const CHAIN = tree([
  ["root", 0],
  ["a", 1],
  ["b", 2],
  ["c", 3],
  ["d", 4],
  ["e", 5],
  ["f", 6],
  ...numbered("leaf", 40, 7),
]);

const chainGeometry: Omit<StickyGeometry, "scrollOffset"> = {
  rowHeight: 22,
  padY: 0,
  viewportHeight: 600,
  maxRows: 5,
};

const COLLAPSED_SIBLING = tree([
  ["acme-api", 0],
  ["generated", 1],
  ["src", 1],
  ["main", 2],
  ["kotlin", 3],
  ["orders", 4],
  ["model", 5],
  ...numbered("m", 30, 6),
]);

/**
 * The rows of `e2e/treeSticky.fixture.tsx`: two sibling folders, one under a chain of four.
 */
const PROJECT = tree([
  ["project", 0],
  ["src", 1],
  ["main", 2],
  ["java", 3],
  ["pkg", 4],
  ...Array.from({ length: 40 }, (_, index): Spec[number] => [`File${index}`, 5]),
  ["test", 1],
  ...Array.from({ length: 40 }, (_, index): Spec[number] => [`t${index}`, 2]),
  ["wide", 0],
]);

const SCANNED: [name: string, fixture: ReturnType<typeof tree>, layout: Omit<StickyGeometry, "scrollOffset">][] = [
  ["deep chain", CHAIN, chainGeometry],
  ["collapsed sibling", COLLAPSED_SIBLING, geometry],
  ["capped chain", T2, { ...geometry, maxRows: 2 }],
];

/**
 * Every scroll offset from just below the top padding to the start of the last row.
 */
function scannedOffsets(fixture: ReturnType<typeof tree>, layout: Omit<StickyGeometry, "scrollOffset">): number[] {
  const lastOffset = layout.padY + (fixture.rows.length - 1) * layout.rowHeight;
  return Array.from({ length: lastOffset - layout.padY }, (_, step) => layout.padY + 1 + step);
}

function compute(fixture: ReturnType<typeof tree>, scrollOffset: number, overrides: Partial<StickyGeometry> = {}) {
  return computeStickyRows(fixture.rows, fixture.indexOfKey, { ...geometry, scrollOffset, ...overrides });
}

function indices(state: { rows: readonly { index: number }[] }) {
  return state.rows.map((row) => row.index);
}

describe("computeStickyRows", () => {
  it("is empty without rows", () => {
    expect(computeStickyRows([], new Map(), { ...geometry, scrollOffset: 100 })).toEqual(NO_STICKY);
  });

  it("is empty at the top", () => {
    expect(compute(T1, 0)).toEqual(NO_STICKY);
    expect(compute(T1, 4)).toEqual(NO_STICKY);
  });

  it("pins a folder once it scrolls under the top", () => {
    expect(compute(T1, 5)).toEqual({
      rows: [
        { index: 0, top: 0 },
        { index: 1, top: 24 },
      ],
      height: 48,
    });
  });

  it("pushes the last row up when its subtree ends", () => {
    expect(compute(T1, 90)).toEqual({
      rows: [
        { index: 0, top: 0 },
        { index: 1, top: 10 },
      ],
      height: 34,
    });
    const at99 = compute(T1, 99);
    expect(at99.rows.at(-1)?.top).toBe(1);
    expect(at99.height).toBe(25);
    expect(compute(T1, 100)).toEqual({ rows: [{ index: 0, top: 0 }], height: 24 });
  });

  it("pins nested folders up to the cap", () => {
    const state = compute(T2, 200);
    expect(indices(state)).toEqual([0, 1, 2, 3]);
    expect(state.rows.map((row) => row.top)).toEqual([0, 24, 48, 72]);
    expect(state.height).toBe(96);
  });

  it("keeps the innermost rows when over the count cap", () => {
    const state = compute(T2, 200, { maxRows: 2 });
    expect(indices(state)).toEqual([2, 3]);
    expect(state.rows.map((row) => row.top)).toEqual([0, 24]);
    expect(state.height).toBe(48);
  });

  it("keeps the innermost rows when over 40% of the viewport", () => {
    const state = compute(T2, 200, { maxRows: 5, viewportHeight: 120 });
    expect(indices(state)).toEqual([2, 3]);
    expect(state.rows.map((row) => row.top)).toEqual([0, 24]);
    expect(state.height).toBe(48);
  });

  it("keeps the outermost rows of the overflowing stack until the innermost rows fit", () => {
    expect(compute(T2, 40, { maxRows: 2 })).toEqual({
      rows: [
        { index: 1, top: 0 },
        { index: 2, top: 24 },
      ],
      height: 48,
    });
    expect(indices(compute(T2, 53, { maxRows: 2 }))).toEqual([2, 3]);
  });

  it("falls back to the outermost rows of a deep chain while the innermost do not fit", () => {
    const chainTops = { rows: [0, 22, 44, 66, 88], height: 110 };
    const at4 = compute(CHAIN, 4, chainGeometry);
    expect(indices(at4)).toEqual([0, 1, 2, 3, 4]);
    expect(at4.rows.map((row) => row.top)).toEqual(chainTops.rows);
    expect(at4.height).toBe(chainTops.height);
    const at24 = compute(CHAIN, 24, chainGeometry);
    expect(indices(at24)).toEqual([1, 2, 3, 4, 5]);
    expect(at24.rows.map((row) => row.top)).toEqual(chainTops.rows);
    expect(at24.height).toBe(chainTops.height);
    const at48 = compute(CHAIN, 48, chainGeometry);
    expect(indices(at48)).toEqual([2, 3, 4, 5, 6]);
    expect(at48.rows.map((row) => row.top)).toEqual(chainTops.rows);
    expect(at48.height).toBe(chainTops.height);
  });

  it("keeps the stack while a collapsed sibling sits above the overflowing chain", () => {
    expect(compute(COLLAPSED_SIBLING, 40)).toEqual({
      rows: [
        { index: 0, top: 0 },
        { index: 2, top: 24 },
        { index: 3, top: 48 },
        { index: 4, top: 72 },
        { index: 5, top: 96 },
      ],
      height: 120,
    });
    const emptyOffsets = [];
    for (let scrollOffset = 5; scrollOffset <= 100; scrollOffset++) {
      if (compute(COLLAPSED_SIBLING, scrollOffset).rows.length === 0) {
        emptyOffsets.push(scrollOffset);
      }
    }
    expect(emptyOffsets).toEqual([]);
  });

  it.each(SCANNED)("never empties the stack below the top of the %s", (_name, fixture, layout) => {
    const emptyOffsets = scannedOffsets(fixture, layout).filter(
      (scrollOffset) => compute(fixture, scrollOffset, layout).rows.length === 0,
    );
    expect(emptyOffsets).toEqual([]);
  });

  it("does not pin an expanded folder without visible children", () => {
    const fixture = tree([["root", 0], ["empty", 1], ...numbered("f", 10, 1)]);
    expect(indices(compute(fixture, 20))).toEqual([0]);
  });

  it("pins the parent of a loading row, never the loading row", () => {
    const fixture = tree([["root", 0], ["folder", 1], ["folder-loading", 2, true], ...numbered("f", 10, 1)]);
    expect(compute(fixture, 40)).toEqual({
      rows: [
        { index: 0, top: 0 },
        { index: 1, top: 12 },
      ],
      height: 36,
    });
    const onlyLoading = tree([
      ["root", 0],
      ["loading", 1, true],
    ]);
    expect(indices(compute(onlyLoading, 10))).toEqual([0]);
  });

  it("finds parents by key in a filtered list", () => {
    const filtered = tree([
      ["root", 0],
      ["src", 1],
      ["main", 2],
      ["App.tsx", 3],
      ["test", 1],
      ["x.ts", 2],
    ]);
    expect(compute(filtered, 40)).toEqual({
      rows: [
        { index: 0, top: 0 },
        { index: 1, top: 24 },
        { index: 2, top: 36 },
      ],
      height: 60,
    });
  });

  it("switches between roots", () => {
    expect(compute(ROOTS, 60)).toEqual({ rows: [{ index: 0, top: -8 }], height: 16 });
    expect(compute(ROOTS, 80)).toEqual({ rows: [{ index: 3, top: 0 }], height: 24 });
  });

  it("is empty when the cap is below one row", () => {
    expect(compute(T1, 50, { viewportHeight: 40 })).toEqual(NO_STICKY);
  });

  it("stops at a parent that does not come before its child", () => {
    const rows: StickyRowInfo[] = [
      { key: "a", depth: 2, parentKey: "b" },
      { key: "b", depth: 2, parentKey: "a" },
      { key: "self", depth: 3, parentKey: "self" },
      ...Array.from({ length: 10 }, (_, index) => ({ key: `f${index}`, depth: 3, parentKey: "self" })),
    ];
    const cyclic = { rows, indexOfKey: new Map(rows.map((row, index) => [row.key, index])) };
    expect(compute(cyclic, 5)).toEqual(NO_STICKY);
    expect(compute(cyclic, 53)).toEqual(NO_STICKY);
  });
});

describe("stickyScrollTarget", () => {
  it("lands the real row under the pointer when the slot is free", () => {
    expect(stickyScrollTarget(T1.rows, T1.indexOfKey, geometry, 1, 1)).toBe(4);
  });

  it("scrolls past ancestors that would cover the row", () => {
    const capped = { ...geometry, maxRows: 2 };
    expect(stickyScrollTarget(T2.rows, T2.indexOfKey, capped, 3, 1)).toBe(28);
    expect(stickyScrollTarget(T2.rows, T2.indexOfKey, capped, 2, 0)).toBe(4);
  });

  it("targets a row below the stack when its slot would be covered", () => {
    const capped = { ...geometry, maxRows: 2 };
    for (const index of [2, 3]) {
      for (const slot of [0, 1]) {
        const target = stickyScrollTarget(T2.rows, T2.indexOfKey, capped, index, slot);
        const state = computeStickyRows(T2.rows, T2.indexOfKey, { ...capped, scrollOffset: target });
        const top = capped.padY + index * capped.rowHeight;
        expect(state.height).toBeLessThanOrEqual(top - target);
        expect(indices(state)).not.toContain(index);
      }
    }
  });

  it("scrolls the outermost pinned folder clear of the fallback stack", () => {
    const capped = { ...geometry, maxRows: 2 };
    expect(stickyScrollTarget(T2.rows, T2.indexOfKey, capped, 1, 0)).toBe(4);
    expect(stickyScrollTarget(T2.rows, T2.indexOfKey, capped, 2, 1)).toBe(4);
  });

  it.each(SCANNED)("never covers a clicked pinned row of the %s", (_name, fixture, layout) => {
    const covered: string[] = [];
    for (const scrollOffset of scannedOffsets(fixture, layout)) {
      const pinned = computeStickyRows(fixture.rows, fixture.indexOfKey, { ...layout, scrollOffset });
      pinned.rows.forEach(({ index }, slot) => {
        const target = stickyScrollTarget(fixture.rows, fixture.indexOfKey, layout, index, slot);
        const state = computeStickyRows(fixture.rows, fixture.indexOfKey, { ...layout, scrollOffset: target });
        const rowTop = layout.padY + index * layout.rowHeight;
        if (state.height > rowTop - target || indices(state).includes(index)) {
          covered.push(`${scrollOffset}:${index}@${slot}->${target}`);
        }
      });
    }
    expect(covered).toEqual([]);
  });
});

describe("uncoveredScrollTarget", () => {
  const layout = { ...geometry, viewportHeight: 300 };
  const target = (key: string, scrollOffset: number) =>
    uncoveredScrollTarget(PROJECT.rows, PROJECT.indexOfKey, { ...layout, scrollOffset }, PROJECT.indexOfKey.get(key)!);

  it("keeps the offset of a row below the stack", () => {
    // `project` and `test` are pinned (48px): t1 starts at 1132, right below them.
    expect(target("t1", 1084)).toBeUndefined();
  });

  it("moves a row the stack covers to just below the stack", () => {
    // t0 starts at 1108, under `project` and `test`; at 1060 only `project` is pinned, above it.
    expect(target("t0", 1100)).toBe(1060);
    expect(target("t0", 1108)).toBe(1060);
  });

  it("moves a pinned row out of the stack", () => {
    // pkg (100) is pinned at 484; at 4 nothing is pinned yet.
    expect(target("pkg", 484)).toBe(4);
  });

  it.each([...SCANNED, ["Project view", PROJECT, layout] as const])(
    "settles every covered row of the %s below the stack",
    (_name, fixture, scanned) => {
      const maxOffset = 2 * scanned.padY + fixture.rows.length * scanned.rowHeight - scanned.viewportHeight;
      const unsettled: string[] = [];
      for (const scrollOffset of scannedOffsets(fixture, scanned)) {
        const first = Math.floor((scrollOffset - scanned.padY) / scanned.rowHeight);
        const last = Math.min(fixture.rows.length - 1, first + Math.ceil(scanned.viewportHeight / scanned.rowHeight));
        for (let index = Math.max(0, first); index <= last; index++) {
          const moved = uncoveredScrollTarget(fixture.rows, fixture.indexOfKey, { ...scanned, scrollOffset }, index);
          if (moved === undefined) {
            continue;
          }
          // The scroller clamps the offset; the row must stay clear there, with nothing left to move.
          const settled = Math.min(moved, maxOffset);
          const state = computeStickyRows(fixture.rows, fixture.indexOfKey, { ...scanned, scrollOffset: settled });
          const rowTop = scanned.padY + index * scanned.rowHeight;
          const again = uncoveredScrollTarget(
            fixture.rows,
            fixture.indexOfKey,
            { ...scanned, scrollOffset: settled },
            index,
          );
          if (
            rowTop < settled + state.height ||
            rowTop + scanned.rowHeight > settled + scanned.viewportHeight ||
            again !== undefined
          ) {
            unsettled.push(`${scrollOffset}:${index}->${settled}`);
          }
        }
      }
      expect(unsettled).toEqual([]);
    },
  );
});

describe("sameStickyState", () => {
  const first = { index: 0, top: 0 };
  const base = { rows: [first, { index: 1, top: 24 }], height: 48 };

  it("is true for equal states", () => {
    expect(sameStickyState(base, { rows: base.rows.map((row) => ({ ...row })), height: 48 })).toBe(true);
  });

  it("is false when any part differs", () => {
    expect(sameStickyState(base, { ...base, height: 47 })).toBe(false);
    expect(sameStickyState(base, { ...base, rows: [first] })).toBe(false);
    expect(sameStickyState(base, { ...base, rows: [first, { index: 1, top: 23 }] })).toBe(false);
    expect(sameStickyState(base, { ...base, rows: [first, { index: 2, top: 24 }] })).toBe(false);
  });
});

/**
 * Maximize Editor / Normalize Splits (IDEA `MaximizeEditorInSplit`): the editor area
 * registers each split's panel group by its layout node id, so the sizes can be read and set.
 */
import { nodeId, splitPath, type LayoutNode } from "./model/tabs";

/** The smallest size of an editor group in a split, in px (the panels' `minSize`). */
export const MIN_SPLIT_SIZE = 120;

export interface SplitSizes {
  /** Panel id → percent, as the group has it mounted (empty before its first layout). */
  getLayout(): Record<string, number>;
  setLayout(layout: Record<string, number>): unknown;
  /** The size of a child panel along the split, in px. */
  size(childId: string): number;
}

export type SplitLayoutSnapshot = Record<string, Record<string, number>>;

type Split = Extract<LayoutNode, { kind: "split" }>;
type SplitPath = { split: Split; child: string }[];

const splits = new Map<string, SplitSizes>();

export function registerSplit(id: string, sizes: SplitSizes): () => void {
  splits.set(id, sizes);
  return () => {
    if (splits.get(id) === sizes) splits.delete(id);
  };
}

/** Mounted sizes for `split` when its panel ids match the layout's children. */
function mountedSizes(split: Split): { sizes: SplitSizes; layout: Record<string, number>; ids: string[] } | null {
  const sizes = splits.get(split.id);
  const layout = sizes?.getLayout() ?? {};
  const mounted = Object.keys(layout);
  const ids = split.children.map(nodeId);
  if (!sizes || mounted.length !== ids.length || !ids.every((id) => mounted.includes(id))) return null;
  return { sizes, layout, ids };
}

/** Sets a split's sizes, unless its mounted panels aren't the split's children yet (the group would throw). */
function setSizes(split: Split, size: (id: string) => number): boolean {
  const m = mountedSizes(split);
  if (!m) return false;
  m.sizes.setLayout(Object.fromEntries(m.ids.map((id) => [id, size(id)])));
  return true;
}

// +1 px for rounding; the pane itself must be larger, or a split too small for anything else isn't "maximized".
const maximized = (path: SplitPath) =>
  path.length > 0 &&
  path.every(({ split, child }) => {
    const sizes = splits.get(split.id);
    return (
      !!sizes &&
      sizes.size(child) > MIN_SPLIT_SIZE + 1 &&
      split.children.every((c) => nodeId(c) === child || sizes.size(nodeId(c)) <= MIN_SPLIT_SIZE + 1)
    );
  });

/** Every split around the pane has its other groups at their minimum size, by the action or by dragging. */
export function isMaximizedInSplit(layout: LayoutNode, paneId: string): boolean {
  return maximized(splitPath(layout, paneId) ?? []);
}

/** Whether squeezing sibling panels around `paneId` can actually grow `paneId`. */
export function canMaximizeInSplit(layout: LayoutNode, paneId: string): boolean {
  const path = splitPath(layout, paneId) ?? [];
  return path.some(({ split, child }) => {
    const m = mountedSizes(split);
    if (!m) return false;
    const total = m.ids.reduce((sum, id) => sum + m.sizes.size(id), 0);
    if (total - (m.ids.length - 1) * MIN_SPLIT_SIZE <= MIN_SPLIT_SIZE + 1) return false;
    return m.ids.some((id) => id !== child && m.sizes.size(id) > MIN_SPLIT_SIZE + 1);
  });
}

/** Captures every mounted split's current panel percentages so they can be restored verbatim. */
export function snapshotSplitLayouts(layout: LayoutNode): SplitLayoutSnapshot {
  const snapshot: SplitLayoutSnapshot = {};
  const walk = (n: LayoutNode) => {
    if (n.kind === "pane") return;
    const m = mountedSizes(n);
    if (m) snapshot[n.id] = { ...m.layout };
    n.children.forEach(walk);
  };
  walk(layout);
  return snapshot;
}

/** Squeezes every sibling group along `paneId`'s split path to its minimum size. */
export function maximizeInSplit(layout: LayoutNode, paneId: string): boolean {
  const path = splitPath(layout, paneId) ?? [];
  let changed = false;
  // The group clamps the other panels to their minimum size.
  for (const { split, child } of path) {
    if (setSizes(split, (id) => (id === child ? 100 : 0))) changed = true;
  }
  return changed;
}

/** Restores each split to its saved percentages, or equalizes it if no matching snapshot exists. */
export function restoreSplitLayouts(layout: LayoutNode, saved?: SplitLayoutSnapshot | null): boolean {
  let changed = false;
  const walk = (n: LayoutNode) => {
    if (n.kind === "pane") return;
    const ids = n.children.map(nodeId);
    const prev = saved?.[n.id];
    const valid =
      !!prev &&
      Object.keys(prev).length === ids.length &&
      ids.every((id) => typeof prev[id] === "number" && Number.isFinite(prev[id]) && prev[id]! > 0);
    if (setSizes(n, valid ? (id) => prev[id]! : () => 100 / n.children.length)) changed = true;
    n.children.forEach(walk);
  };
  walk(layout);
  return changed;
}

/** Grows the pane in every split around it, or, if it already is maximized, gives every split equal sizes. */
export function toggleMaximizedInSplit(layout: LayoutNode, paneId: string): void {
  const path = splitPath(layout, paneId) ?? [];
  if (maximized(path)) {
    restoreSplitLayouts(layout);
    return;
  }
  maximizeInSplit(layout, paneId);
}

/** Gives every split in the editor area equal panel sizes (`<C-w>=`). */
export function equalizeSplits(layout: LayoutNode): boolean {
  return restoreSplitLayouts(layout);
}

/** Maximizes `paneId` along a single split axis (`row` for `<C-w>|`, `column` for `<C-w>_`). */
export function maximizeSplitAxis(layout: LayoutNode, paneId: string, axis: "row" | "column"): boolean {
  const path = splitPath(layout, paneId) ?? [];
  let changed = false;
  for (const { split, child } of path) {
    if (split.dir !== axis) continue;
    if (setSizes(split, (id) => (id === child ? 100 : 0))) changed = true;
  }
  return changed;
}

/** Resizes `paneId` along `axis` by `deltaPercent` (positive grows, negative shrinks) against an adjacent sibling. */
export function resizeSplit(layout: LayoutNode, paneId: string, axis: "row" | "column", deltaPercent: number): boolean {
  if (!deltaPercent) return false;
  const path = splitPath(layout, paneId) ?? [];
  for (let i = path.length - 1; i >= 0; i--) {
    const { split, child } = path[i]!;
    if (split.dir !== axis) continue;
    const m = mountedSizes(split);
    if (!m) continue;
    const idx = m.ids.indexOf(child);
    if (idx < 0) continue;
    const neighbor = m.ids[idx + 1] ?? m.ids[idx - 1];
    if (!neighbor) continue;
    const cur = m.layout[child] ?? 0;
    const other = m.layout[neighbor] ?? 0;
    const pair = cur + other;
    if (pair <= 0) continue;
    const totalPx = m.ids.reduce((sum, id) => sum + m.sizes.size(id), 0);
    const minPct = totalPx > 0 ? Math.min(pair / 2, (MIN_SPLIT_SIZE / totalPx) * 100) : Math.min(pair / 2, 10);
    const nextCur = Math.max(minPct, Math.min(pair - minPct, cur + deltaPercent));
    if (Math.abs(nextCur - cur) < 0.01) return false;
    m.sizes.setLayout({ ...m.layout, [child]: nextCur, [neighbor]: pair - nextCur });
    return true;
  }
  return false;
}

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

type Split = Extract<LayoutNode, { kind: "split" }>;
type SplitPath = { split: Split; child: string }[];

const splits = new Map<string, SplitSizes>();

export function registerSplit(id: string, sizes: SplitSizes): () => void {
  splits.set(id, sizes);
  return () => {
    if (splits.get(id) === sizes) splits.delete(id);
  };
}

/** Sets a split's sizes, unless its mounted panels aren't the split's children yet (the group would throw). */
function setSizes(split: Split, size: (id: string) => number) {
  const sizes = splits.get(split.id);
  const mounted = Object.keys(sizes?.getLayout() ?? {});
  const ids = split.children.map(nodeId);
  if (!sizes || mounted.length !== ids.length || !ids.every((id) => mounted.includes(id))) return;
  sizes.setLayout(Object.fromEntries(ids.map((id) => [id, size(id)])));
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

/** Grows the pane in every split around it, or, if it already is maximized, gives every split equal sizes. */
export function toggleMaximizedInSplit(layout: LayoutNode, paneId: string): void {
  const path = splitPath(layout, paneId) ?? [];
  if (maximized(path)) {
    const walk = (n: LayoutNode) => {
      if (n.kind === "pane") return;
      setSizes(n, () => 100 / n.children.length);
      n.children.forEach(walk);
    };
    walk(layout);
    return;
  }
  // The group clamps the other panels to their minimum size.
  for (const { split, child } of path) setSizes(split, (id) => (id === child ? 100 : 0));
}

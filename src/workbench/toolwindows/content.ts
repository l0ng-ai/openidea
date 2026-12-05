import type { TabStripHandle } from "@/ui/Tabs";

/** Content tab strips of each tool window, in its header or content (Run sessions, Find tabs, terminals, query results…). */
const strips = new Map<string, Set<TabStripHandle>>();
const registries = new Map<string, (handle: TabStripHandle) => () => void>();

/** The `TabStripRegistry` value for tool window `id` (stable per id). */
export function contentTabRegistry(id: string): (handle: TabStripHandle) => () => void {
  let fn = registries.get(id);
  if (!fn) {
    fn = (handle) => {
      let set = strips.get(id);
      if (!set) strips.set(id, (set = new Set()));
      set.add(handle);
      return () => void set.delete(handle);
    };
    registries.set(id, fn);
  }
  return fn;
}

/** Pins or unpins the selected content tab of tool window `id`; false when it has none that can be pinned. */
export function togglePinSelectedContent(id: string): boolean {
  for (const strip of strips.get(id) ?? []) if (strip.togglePinSelected()) return true;
  return false;
}

/** Whether tool window `id` has a content tab strip with more than one tab. */
export function canSelectAdjacentContent(id: string): boolean {
  for (const strip of strips.get(id) ?? []) if (strip.canSelectAdjacent?.()) return true;
  return false;
}

/** Selects the next (1) or previous (-1) content tab of tool window `id`; false when it has fewer than two. */
export function selectAdjacentContent(id: string, delta: 1 | -1): boolean {
  for (const strip of strips.get(id) ?? []) if (strip.selectAdjacent?.(delta)) return true;
  return false;
}

/** Closes the selected content tab of tool window `id`; false when it has none that can be closed. */
export function closeSelectedContent(id: string): boolean {
  for (const strip of strips.get(id) ?? []) if (strip.closeSelected()) return true;
  return false;
}

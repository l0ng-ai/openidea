const rangesByName = new Map<string, Map<HTMLElement, readonly Range[]>>();

/** Visible panes share each CSS highlight. Even an empty registry entry makes WebKit
 * resolve highlight styles for text painted elsewhere in the window. */
export function setPaneHighlights(name: string, pane: HTMLElement, ranges: readonly Range[], priority = 0) {
  const registry = globalThis.CSS?.highlights;
  if (!registry || typeof Highlight === "undefined") return;

  let panes = rangesByName.get(name);
  if (ranges.length) {
    if (!panes) {
      panes = new Map();
      rangesByName.set(name, panes);
    }
    panes.set(pane, ranges);
  } else if (!panes?.delete(pane)) {
    return;
  }

  // Mutate the existing Highlight so WebKit repaints ranges that lost their highlight.
  const highlight = registry.get(name) ?? new Highlight();
  highlight.clear();
  if (!panes.size) {
    registry.delete(name);
    rangesByName.delete(name);
    return;
  }
  for (const list of panes.values()) {
    for (const range of list) highlight.add(range);
  }
  if (!registry.has(name)) {
    highlight.priority = priority;
    registry.set(name, highlight);
  }
}

import { usePaneShown } from "./paneShown";
import { useCallback, useLayoutEffect, useRef } from "react";

const rangesByName = new Map<string, Map<HTMLElement, readonly AbstractRange[]>>();

/** Visible panes share each CSS highlight. Even an empty registry entry makes WebKit
 * resolve highlight styles for text painted elsewhere in the window. */
function setPaneHighlights(name: string, pane: HTMLElement, ranges: readonly AbstractRange[], priority = 0) {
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

/** Registrations belong to this mounted consumer for as long as its pane is showing. */
export function usePaneHighlights(enabled = true) {
  const shown = usePaneShown();
  const owned = useRef<Map<string, HTMLElement> | null>(null);
  useLayoutEffect(() => {
    if (!shown || !enabled) return;
    const names = new Map<string, HTMLElement>();
    owned.current = names;
    return () => {
      owned.current = null;
      for (const [name, pane] of names) setPaneHighlights(name, pane, []);
    };
  }, [enabled, shown]);

  return useCallback((name: string, pane: HTMLElement, ranges: readonly AbstractRange[], priority = 0) => {
    const names = owned.current;
    if (!names) return;
    const previous = names.get(name);
    if (previous && previous !== pane) setPaneHighlights(name, previous, []);
    if (ranges.length) names.set(name, pane);
    else names.delete(name);
    setPaneHighlights(name, pane, ranges, priority);
  }, []);
}

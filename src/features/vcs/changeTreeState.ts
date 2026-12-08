/**
 * The commit tree's view state that outlives the window (#8478): the groups and folders the
 * user collapsed. Kept per project and per tree in localStorage, like the commit dialog's
 * size: it is a preference of the view, not part of the project's settings.
 */

import type { RemoteTarget } from "@/bindings";

export function changeTreeKey(root: string | null, tree: "commit" | "local" | "dialog", target: RemoteTarget | null) {
  return root && tree !== "dialog" ? `openidea.vcs.changeTree.${tree}:${JSON.stringify([target, root])}` : null;
}

/** Groups that start collapsed when nothing was remembered, as IDEA opens a project. */
const DEFAULT_COLLAPSED = ["group:unversioned", "group:ignored"];

export function loadCollapsed(key: string | null): string[] {
  if (key === null) return [...DEFAULT_COLLAPSED];
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return [...DEFAULT_COLLAPSED];
    const saved = JSON.parse(raw) as unknown;
    return Array.isArray(saved) ? saved.filter((k): k is string => typeof k === "string") : [...DEFAULT_COLLAPSED];
  } catch {
    return [...DEFAULT_COLLAPSED];
  }
}

export function saveCollapsed(key: string | null, keys: Iterable<string>): void {
  if (key === null) return;
  try {
    localStorage.setItem(key, JSON.stringify([...keys]));
  } catch {
    // Private mode etc.: the state just isn't remembered.
  }
}

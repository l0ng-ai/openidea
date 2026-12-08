/**
 * The commit tree's view state that outlives the window (#8478): the groups and folders the
 * user collapsed. Kept per project and per tree in localStorage, like the commit dialog's
 * size: it is a preference of the view, not part of the project's settings.
 */

/** The trees that remember their collapsed nodes: the Commit and Local Changes tabs. */
export type PersistedChangeTree = "commit" | "local";

const keyOf = (root: string | null, tree: PersistedChangeTree) => `openidea.vcs.changeTree.${tree}.${root ?? ""}`;

/** Groups that start collapsed when nothing was remembered, as IDEA opens a project. */
const DEFAULT_COLLAPSED = ["group:unversioned", "group:ignored"];

/** The collapsed nodes remembered for `tree` in `root`; the defaults when nothing is remembered. */
export function loadCollapsed(root: string | null, tree: PersistedChangeTree): string[] {
  try {
    const raw = localStorage.getItem(keyOf(root, tree));
    if (raw === null) return [...DEFAULT_COLLAPSED];
    const saved = JSON.parse(raw) as unknown;
    return Array.isArray(saved) ? saved.filter((k): k is string => typeof k === "string") : [...DEFAULT_COLLAPSED];
  } catch {
    return [...DEFAULT_COLLAPSED];
  }
}

/** Remembers the collapsed nodes of `tree` in `root` for the next window. */
export function saveCollapsed(root: string | null, tree: PersistedChangeTree, keys: Iterable<string>): void {
  try {
    localStorage.setItem(keyOf(root, tree), JSON.stringify([...keys]));
  } catch {
    // Private mode etc.: the state just isn't remembered.
  }
}

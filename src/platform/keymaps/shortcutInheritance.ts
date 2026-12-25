import type { Keymap } from "../keymap";

/** The parent owns the shared shortcuts. Only the focused member handles the event. */
export const shortcutFamilies: ReadonlyMap<string, readonly string[]> = new Map([
  [
    "view.jumpToSource",
    [
      "project.open",
      "debug.jumpToSource",
      "debug.memory.jumpToSource",
      "diff.jumpToSource",
      "docker.jumpToSource",
      "find.popup.openResult",
    ],
  ],
  ["vcs.showDiff", ["vcs.log.changes.showDiff", "diff.dirs.showDiff", "analysis.duplicates.showDiff"]],
]);

/** A parent that only holds its children's shortcuts and never runs from the keyboard itself. */
export const isShortcutGroup = (id: string): boolean => id === "view.jumpToSource";

const parents = new Map<string, string>();
for (const [parent, children] of shortcutFamilies) {
  for (const child of children) parents.set(child, parent);
}

/** Even an empty assignment detaches a child until Reset Shortcuts. */
export function shortcutParent(id: string, overrides?: Keymap): string | undefined {
  return overrides && Object.hasOwn(overrides, id) ? undefined : parents.get(id);
}

/** Leave preset-specific defaults intact until the parent is edited. */
export function shortcutOverride(id: string, overrides: Keymap): string[] | undefined {
  return overrides[shortcutParent(id, overrides) ?? id];
}

/** Expand only for dispatch, keeping the saved overrides sparse and in priority order. */
export function dispatchOverrides(overrides: Keymap): Keymap {
  const result: Keymap = {};
  for (const [id, keys] of Object.entries(overrides)) {
    const children = shortcutFamilies.get(id);
    if (!children) {
      result[id] = keys;
      continue;
    }
    if (!isShortcutGroup(id)) result[id] = keys;
    for (const child of children) {
      if (!Object.hasOwn(overrides, child)) result[child] = keys;
    }
  }
  return result;
}

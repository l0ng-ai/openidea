import type { ReactNode } from "react";
import { create } from "zustand";

// ---------------------------------------------------------------------------
// Extra groups in the Bookmarks tool window (e.g. the debugger's breakpoints).
// Features contribute them here instead of the Bookmarks view importing them:
// the view renders each group's nodes below the bookmark lists and delegates
// opening, toggling and removing them back to the group.

/**
 * A node of an extra group in the Bookmarks tool window.
 */
export interface BookmarkGroupNode {
  /** Unique across the whole Bookmarks tree; prefix it with the group's `id`. */
  key: string;
  /** Row text for speed search and the default row; its tooltip defaults to `label`. */
  label: string;
  /** Icon name from `ui/icons`; the default row shows none without it. */
  icon?: string;
  /** Grey text after the label. */
  detail?: string;
  /** Native tooltip of the row; defaults to `label`. */
  title?: string;
  /** File behind the node: shown in the preview pane and selected by Select in Project View. */
  path?: string;
  /** Zero-based line shown in the preview pane. */
  line?: number;
  /** `line` isn't in the file at the moment: nothing is previewed. */
  gone?: boolean;
  /** Child nodes; makes the row expandable. */
  children?: readonly BookmarkGroupNode[];
  /** Replaces the default row content (icon, label, detail) with the group's own ReactNode. */
  render?: () => ReactNode;
}

/**
 * The nodes a group currently offers and the grey text beside its row label.
 */
export interface BookmarkGroupState {
  /** Nodes of the group; an empty list hides the group. */
  nodes: readonly BookmarkGroupNode[];
  /** Grey text after the group row's label, e.g. a count. */
  detail?: string;
}

/**
 * A context-menu action a group offers for selected group nodes.
 */
export interface BookmarkGroupAction {
  /** Localized label of the menu item. */
  label: string;
  /** Runs the action. */
  run(): void;
}

/**
 * An extra group of nodes shown below the bookmark lists in the Bookmarks tool window.
 */
export interface BookmarkGroupContribution {
  /** Unique id of the group; also the prefix to use in its nodes' keys. */
  id: string;
  /** English catalog key of the group's label, translated by the view via `tx()`. */
  label: string;
  /** Icon name from `ui/icons`. */
  icon: string;
  /** Order; lower first, after the bookmark lists. */
  order?: number;
  /** React hook returning the group's current nodes and detail; subscribes the group to its own data. */
  useNodes(): BookmarkGroupState;
  /** Opens the node's file; `options.preview` is true only for autoscroll previews. */
  open?(node: BookmarkGroupNode, options?: { preview?: boolean }): void;
  /** Context-menu action for the selected group nodes, or null when none of them support it. */
  toggle?(nodes: readonly BookmarkGroupNode[]): BookmarkGroupAction | null;
  /** Context-menu action removing the selected group nodes, or null when none of them support it. */
  remove?(nodes: readonly BookmarkGroupNode[]): BookmarkGroupAction | null;
}

/** Registered bookmark groups by id. */
export const useBookmarkGroups = create<{ groups: Map<string, BookmarkGroupContribution> }>(() => ({
  groups: new Map(),
}));

/** Registers a group of nodes below the bookmark lists; returns the disposer. */
export function registerBookmarkGroup(group: BookmarkGroupContribution): () => void {
  useBookmarkGroups.setState((s) => ({ groups: new Map(s.groups).set(group.id, group) }));
  return () =>
    useBookmarkGroups.setState((s) => {
      if (s.groups.get(group.id) !== group) return s;
      const groups = new Map(s.groups);
      groups.delete(group.id);
      return { groups };
    });
}

/** Registered bookmark groups in display order. */
export function bookmarkGroups(
  map: ReadonlyMap<string, BookmarkGroupContribution> = useBookmarkGroups.getState().groups,
): BookmarkGroupContribution[] {
  return [...map.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
}

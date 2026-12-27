/** The shelved changelists read so far, and the one an action applies to. */
import { create } from "zustand";
import type { ShelvedChangeList, ShelfDiffFile } from "@/bindings";
import { useCommit } from "./commitStore";

export interface ShelfState {
  shelves: ShelvedChangeList[];
  loaded: boolean;
  diffs: Record<string, ShelfDiffFile[]>;
  /** Expanded shelf and group nodes; kept here so the tree keeps its state while the tab is not shown. */
  expanded: { root: string | null; grouping: string; keys: ReadonlySet<string> } | null;
}

export const useShelf = create<ShelfState>(() => ({ shelves: [], loaded: false, diffs: {}, expanded: null }));

export interface ShelfTarget {
  id: string;
  path?: string;
}

export function shelfTarget(arg?: unknown): { entry: ShelvedChangeList; path?: string } | null {
  const key = typeof arg === "string" ? arg : useCommit.getState().selectedShelf;
  const target =
    arg && typeof arg === "object" && "id" in arg
      ? (arg as ShelfTarget)
      : key
        ? { id: key.split("\u0000")[0]!, path: key.split("\u0000")[1] }
        : null;
  const entry = useShelf.getState().shelves.find((s) => s.id === target?.id);
  if (!entry || (target?.path && !entry.files.some((f) => f.path === target.path))) return null;
  return { entry, path: target?.path };
}

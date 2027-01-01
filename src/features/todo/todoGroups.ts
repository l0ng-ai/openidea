/** The TODO items each tab lists, and the count on the window's button. */
import { useMemo } from "react";
import { useEditorRegistry } from "@/editor/api";
import { useLocalChanges } from "@/workbench/contributions";
import { changedPaths, countItems, groupTodos, mergeLive, type TodoGroup } from "./model";
import { activePatterns, todoFilterKeywords, useTodoSettings } from "@/platform/todo";
import { useTodoFilterSelection } from "@/platform/todoFilterSelection";
import { useTodos } from "./store";
import { type ScopeTab, useTodoView } from "./todoViewState";

export function keywordFilter(hidden: readonly string[], all: readonly string[]): Set<string> | null {
  return hidden.length ? new Set(all.filter((k) => !hidden.includes(k))) : null;
}

/** Files of the chosen change list (the VCS change lists; empty without VCS). */
export function useChangedPaths(): Set<string> {
  const lists = useLocalChanges((s) => s.lists);
  const listId = useTodoView((s) => s.changelist);
  return useMemo(() => changedPaths(lists, listId), [lists, listId]);
}

/** Groups for a tab (exported for the badge and tests). */
export function useTodoGroups(tab: ScopeTab, openPaths?: ReadonlySet<string>): TodoGroup[] {
  const scanned = useTodos((s) => s.scanned);
  const scoped = useTodos((s) => s.scoped);
  const live = useTodos((s) => s.live);
  const hidden = useTodoView((s) => s.hidden);
  const settings = useTodoSettings();
  const selectedFilter = useTodoFilterSelection("view");
  const current = useEditorRegistry((s) => s.active?.ctx.path ?? null);
  const changed = useChangedPaths();
  return useMemo(() => {
    const keywords =
      todoFilterKeywords(settings, selectedFilter) ??
      keywordFilter(
        hidden,
        activePatterns(settings).map((p) => p.keyword.trim()),
      );
    if (tab === "scope") {
      // Open Files membership comes from the tabs, even when the last scan found no matches there.
      if (openPaths) return groupTodos(mergeLive(scoped, live), { keywords, paths: openPaths });
      // Open editors' unsaved text, for the files the scope scan found.
      const inScope = new Map([...live].filter(([path]) => scoped.has(path)));
      return groupTodos(mergeLive(scoped, inScope), { keywords });
    }
    const merged = mergeLive(scanned, live);
    if (tab === "changes") return groupTodos(merged, { keywords, paths: changed });
    return groupTodos(merged, tab === "file" ? { keywords, path: current } : { keywords });
  }, [scanned, scoped, live, hidden, settings, selectedFilter, tab, current, changed, openPaths]);
}

export function useTodoBadge(): number | null {
  const n = countItems(useTodoGroups("project"));
  return n || null;
}

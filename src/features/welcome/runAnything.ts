/**
 * Run Anything `open`: lists recent projects and opens the chosen one as Open Recent does
 * (an open project's window comes to the front; otherwise the "open project in" setting applies).
 */
import type { RunAnythingItem, RunAnythingProvider } from "@/workbench/contributions";
import { filterRecent, loadRecent, openRecent, useRecent, type RecentMatch } from "./recent";

/** The filter of `open` / `open <filter>`; null for any other command. */
export function openFilter(text: string): string | null {
  const match = /^open(?:\s+(.*))?$/i.exec(text.trim());
  return match ? (match[1] ?? "") : null;
}

let loadingRecent: Promise<void> | null = null;

/** Loads the recent projects once, on first use, sharing a load already under way. */
function ensureRecent() {
  if (useRecent.getState().loaded || loadingRecent) return;
  loadingRecent = loadRecent().finally(() => {
    loadingRecent = null;
  });
}

/** A recent project's row: its name, then its path and branch. Not a command, so not kept in history. */
function projectItem(match: RecentMatch): RunAnythingItem {
  const branch = match.project.branch ? ` · ${match.project.branch}` : "";
  return {
    key: match.project.path,
    label: match.project.name,
    detail: `${match.displayPath}${branch}`,
    icon: "folder",
    completion: `open ${match.project.name}`,
    addToHistory: false,
    run: () => void openRecent(match.project),
  };
}

export const projectsRunAnything: RunAnythingProvider = {
  id: "welcome.projects",
  group: "Recent Projects",
  order: 5,
  items(query) {
    const filter = openFilter(query);
    if (filter === null) return [];
    ensureRecent();
    const { projects, loaded, home } = useRecent.getState();
    return loaded ? filterRecent(projects, filter, home).map(projectItem) : [];
  },
  subscribe(listener) {
    ensureRecent();
    return useRecent.subscribe((state, previous) => {
      if (state.projects !== previous.projects || state.loaded !== previous.loaded) listener();
    });
  },
};

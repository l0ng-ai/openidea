/**
 * Find tool window results ("Open in Find Window"), one tab per search. As in
 * IDEA a new search replaces the selected tab unless that tab is pinned.
 */
import { create } from "zustand";
import { whenAllSynced } from "@/editor/api";
import { call, commands, nextRequestId, type SearchQuery } from "@/platform/ipc";
import type { FindResultsSource } from "@/workbench/contributions";
import type { MenuItem } from "@/ui";
import { loadJson, saveJson } from "../common/open";
import { maybeToolWindowService } from "../common/services";
import { cancelRequest, streamSearch } from "@/platform/textSearch";
import { NO_MARKS, excludedIn, excludedStarts, renewedKeys, type ReplaceMarks } from "./replaceFlow";
import { FindSession, IDLE, countFileMatches, type FindDeps, type FindState } from "./session";

export interface FindTab {
  id: number;
  title: string;
  query: SearchQuery;
  replacement: string | null;
  /** Replace keeps the case of each occurrence. */
  preserveCase?: boolean;
  /** Kept when a new search runs (Pin Tab). */
  pinned?: boolean;
  state: FindState;
  /** In-file results reveal their line on selection while keeping focus in the tree. */
  editorResults?: boolean;
}

interface FindWindowState {
  tabs: FindTab[];
  active: number | null;
}

export const useFindWindow = create<FindWindowState>(() => ({ tabs: [], active: null }));

/** Excluded (⌫) / replaced usages per Find tab, shared by the view and the export action. */
export const useFindMarks = create<{ byTab: Record<number, ReplaceMarks> }>(() => ({ byTab: {} }));
export const setFindMarks = (tab: number, marks: ReplaceMarks) =>
  useFindMarks.setState((s) => ({ byTab: { ...s.byTab, [tab]: marks } }));
const marksOf = (tab: number) => useFindMarks.getState().byTab[tab] ?? NO_MARKS;

export function ipcFindDeps(): FindDeps {
  return {
    validate: (q) => call(commands.searchValidate(q, null)).then(() => undefined),
    start: streamSearch,
    cancel: cancelRequest,
    nextRequestId,
  };
}

const sessions = new Map<number, FindSession>();
/** Per tab, the keys excluded usages have in new results, until those are shown. */
const renewed = new Map<number, Map<string, readonly string[]>>();
let nextTab = 1;
const MAX_TABS = 8;

function patchTab(id: number, patch: Partial<FindTab>) {
  useFindWindow.setState((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, ...patch } : t)) }));
}

function renewMarks(id: number) {
  const keys = renewed.get(id);
  renewed.delete(id);
  if (!keys?.size) return;
  const marks = marksOf(id);
  setFindMarks(id, { ...marks, excluded: new Set([...marks.excluded].flatMap((key) => keys.get(key) ?? [key])) });
}

export interface OpenInFindWindowOptions {
  replacement?: string | null;
  preserveCase?: boolean;
  /** IDEA's "Open results in new tab": keep the active tab instead of replacing it. */
  newTab?: boolean;
  deps?: FindDeps;
}

export function openInFindWindow(
  query: SearchQuery,
  title: string,
  { replacement = null, preserveCase = false, newTab = false, deps = ipcFindDeps() }: OpenInFindWindowOptions = {},
) {
  const id = nextTab++;
  const session = new FindSession(deps, (state) => {
    renewMarks(id);
    patchTab(id, { state });
  });
  sessions.set(id, session);
  useFindWindow.setState((s) => {
    const tab: FindTab = { id, title, query, replacement, preserveCase, state: IDLE };
    const reused = newTab ? undefined : s.tabs.find((t) => t.id === s.active && !t.pinned);
    if (reused) {
      sessions.get(reused.id)?.dispose();
      sessions.delete(reused.id);
    }
    let tabs = reused ? s.tabs.map((t) => (t === reused ? tab : t)) : [...s.tabs, tab];
    while (tabs.length > MAX_TABS) {
      // A pinned first tab stays while an unpinned one can go: the earliest search (ids grow; a
      // reused tab keeps its place), the selected one only when it is the last unpinned.
      const earliest = (list: FindTab[]) =>
        list.reduce<FindTab | undefined>((a, t) => (a && a.id < t.id ? a : t), undefined);
      const unpinned = tabs[0]!.pinned ? tabs.filter((t) => !t.pinned && t.id !== id) : [];
      const spare = earliest(unpinned.filter((t) => t.id !== s.active)) ?? earliest(unpinned);
      const old = spare ?? tabs[0]!;
      sessions.get(old.id)?.dispose();
      sessions.delete(old.id);
      tabs = tabs.filter((t) => t !== old);
    }
    return { tabs, active: id };
  });
  void session.search(query);
  maybeToolWindowService()?.show("find", true);
  return id;
}

/** Use the normal Find session/tab lifecycle for live editor results. */
export function openEditorResults(source: FindResultsSource) {
  const id = openInFindWindow(source.query, source.title, {
    deps: {
      validate: async () => {},
      nextRequestId,
      cancel: () => {},
      start: async (_request, _query, onFile) => {
        const file = source.read();
        const matches = countFileMatches(file);
        if (matches) onFile(file);
        return { files: matches ? 1 : 0, matches, limitHit: false, cancelled: false, elapsedMs: 0 };
      },
    },
  });
  patchTab(id, { editorResults: true });
  return id;
}

export function pinFindTab(id: number, pinned: boolean) {
  patchTab(id, { pinned });
}

export const findTreeActions: { setAll: ((collapse: boolean) => void) | null } = { setAll: null };

/** Rerun of the selected tab (⌘R in the Find tool window). */
export function rerunActiveFindTab() {
  const s = useFindWindow.getState();
  const id = s.active ?? s.tabs.at(-1)?.id;
  if (id != null) rerunFindTab(id);
}

/** Usages stay excluded where their code is now; those in `replaced` files have been moved already. */
export function rerunFindTab(id: number, replaced: readonly string[] = []) {
  const tab = useFindWindow.getState().tabs.find((t) => t.id === id);
  const session = sessions.get(id);
  if (!tab || !session) return;
  renewMarks(id);
  session.forget(replaced);
  void session.search(tab.query, async () => {
    // The search reads the backend's text: with edits still to be sent, its lines are others than here.
    if (marksOf(id).excluded.size) await whenAllSynced();
    const started = excludedStarts(marksOf(id), (path) => session.fileOf(path));
    return (path, old, now) => {
      for (const key of excludedIn(marksOf(id), path)) {
        let keys = renewed.get(id);
        if (!keys) renewed.set(id, (keys = new Map()));
        keys.set(key, renewedKeys(key, started.get(key), old, now));
      }
    };
  });
}

export function stopFindTab(id: number) {
  sessions.get(id)?.cancel();
}

export function closeFindTab(id: number) {
  sessions.get(id)?.dispose();
  sessions.delete(id);
  useFindWindow.setState((s) => {
    const i = s.tabs.findIndex((t) => t.id === id);
    const tabs = s.tabs.filter((t) => t.id !== id);
    const active = s.active === id ? (tabs[Math.min(i, tabs.length - 1)]?.id ?? null) : s.active;
    return { tabs, active };
  });
  // As in IDEA, the tool window and its stripe button go away with its last tab.
  if (!useFindWindow.getState().tabs.length) maybeToolWindowService()?.hide("find", { removeFromStripe: true });
}

export function disposeFindWindow() {
  sessions.forEach((s) => s.dispose());
  sessions.clear();
  useFindWindow.setState({ tabs: [], active: null });
}

// ---------------------------------------------------------------------------
// View options (persisted), in the tool window's ⋮ menu.

const OPTIONS_KEY = "openidea.find.view.v1";

export interface FindViewOptions {
  /** Code preview beside the results (IDEA: on). */
  preview: boolean;
  /** Group files by directory; off lists files flat (IDEA's default). */
  groupByDirectory: boolean;
}

export const useFindViewOptions = create<FindViewOptions>(() => ({
  preview: true,
  groupByDirectory: false,
  ...loadJson<Partial<FindViewOptions>>(OPTIONS_KEY, {}),
}));

useFindViewOptions.subscribe((s) =>
  saveJson(OPTIONS_KEY, { preview: s.preview, groupByDirectory: s.groupByDirectory }),
);

/** The Find tool window's ⋮ menu entries. */
export function useFindHeaderMenu(): MenuItem[] {
  const options = useFindViewOptions();
  return [
    { kind: "header", label: "Group By" },
    {
      id: "groupByDirectory",
      label: "Directory",
      checked: options.groupByDirectory,
      run: () => useFindViewOptions.setState({ groupByDirectory: !options.groupByDirectory }),
    },
    { kind: "separator" },
    {
      id: "preview",
      label: "Preview Source",
      checked: options.preview,
      run: () => useFindViewOptions.setState({ preview: !options.preview }),
    },
  ];
}

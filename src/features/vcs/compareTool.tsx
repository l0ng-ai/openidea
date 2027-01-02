/**
 * The Compare tool window: `Show Diff with Working Tree` shows the worktree diff
 * in the sidebar instead of a dialog, with Jump to Source, Get and Swap Sides (#2442).
 * Branch and revision comparisons open here too (one closable tab per comparison,
 * titled after what is compared, as in IDEA's VCS changes tool window): Compare with
 * Branch…/Revision… on a folder or multi-selection, two-commit Compare Versions from
 * the Git Log and the branches' Show Diff between two revisions (#7813). A single
 * file keeps its diff editor tab, and Compare with Current keeps the two-pane
 * BranchComparisonEditor.
 */
import { useCallback, useEffect, useRef } from "react";
import { create } from "zustand";
import { IconButton, Tabs, Toolbar, showContextMenu, type MenuItem } from "@/ui";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import {
  maybeEditorService,
  notifications,
  registerToolWindow,
  type EditorInput,
  type OpenEditorTab,
} from "@/workbench/contributions";
import { hideToolWindow, showToolWindow } from "@/workbench/toolwindows/store";
import { COMBINED_DIFF_KIND, useCombinedDiffFile, type CombinedDiffData } from "./allInOneDiff";
import { combinedDiffInput, DIFF_KIND, diffInput, openDiff, openVcsDiff, withChain, type DiffData } from "./diffInput";
import { focusedDiffSource } from "./diffSource";
import { getFilesFromRevision } from "./logChanges";
import {
  ChangesBetweenDialog,
  comparisonDiffData,
  selectionRevisionFiles,
  type ComparisonFile,
  type ComparisonResults,
  type Revision,
  type ScopedComparison,
} from "./operations";
import { repositoryPath } from "./repositoryPaths";
import { baseName } from "./model";
import { showCreatePatchForComparison } from "./patches";
import { currentRepo, vcsKindOf } from "./store";
import styles from "./common.module.css";

/** One comparison open in the tool window: IDEA's closable tab of the VCS changes view. */
export interface CompareTab {
  id: number;
  title: string;
  from: Revision;
  to: Revision | null;
  repositories?: readonly string[];
  scope?: ScopedComparison;
  repo?: string | null;
}

/** The caption of a comparison, as on the comparison window's title bar. */
export function comparisonTitle(from: Revision, to: Revision | null): string {
  return to
    ? tx`Changes between ${from.label} and ${to.label}`
    : tx`Changes between ${from.label} and Local Working Tree`;
}

interface CompareToolState {
  tabs: CompareTab[];
  activeId: number | null;
  swapped: boolean;
  current: ComparisonFile | null;
  /** The files of the tree's selected rows, those under selected directories included (Get). */
  selection: readonly ComparisonFile[];
  files: readonly ComparisonFile[];
  /** The last loaded comparison of each tab, shown again at once when switching back. */
  results: Record<number, ComparisonResults>;
  setResult: (id: number, result: ComparisonResults) => void;
  /** Bumped by Refresh and Get so the list reloads without leaving the tool window. */
  reloads: number;
  show: (
    from: Revision,
    to: Revision | null,
    repositories?: readonly string[],
    scope?: ScopedComparison,
    repo?: string | null,
  ) => void;
  activate: (id: number) => void;
  closeTab: (id: number) => void;
  close: () => void;
  toggleSwapped: () => void;
  select: (file: ComparisonFile | null) => void;
  choose: (files: readonly ComparisonFile[]) => void;
  refresh: () => void;
}

export const useCompareTool = create<CompareToolState>()((set) => ({
  tabs: [],
  activeId: null,
  swapped: false,
  current: null,
  selection: [],
  files: [],
  results: {},
  reloads: 0,
  setResult: (id, result) => set((s) => ({ results: { ...s.results, [id]: result } })),
  show: (from, to, repositories, scope, repo) =>
    set((s) => {
      const id = (s.tabs.at(-1)?.id ?? 0) + 1;
      return {
        tabs: [...s.tabs, { id, title: comparisonTitle(from, to), from, to, repositories, scope, repo }],
        activeId: id,
        swapped: false,
        current: null,
        selection: [],
        files: [],
      };
    }),
  // The selection belongs to the shown list, which a tab switch remounts.
  activate: (activeId) =>
    set((s) => (s.activeId === activeId ? s : { activeId, current: null, selection: [], files: [] })),
  closeTab: (id) => {
    const { tabs, activeId, results } = useCompareTool.getState();
    const next = tabs.filter((tab) => tab.id !== id);
    const keptResults = { ...results };
    delete keptResults[id];
    set({
      tabs: next,
      activeId: next.length ? (id === activeId ? next.at(-1)!.id : activeId) : null,
      results: keptResults,
      ...(id === activeId ? { current: null, selection: [], files: [] } : {}),
      ...(next.length ? {} : { swapped: false }),
    });
    if (!next.length) disposeCompareWindowNow();
  },
  close: () => set({ tabs: [], activeId: null, swapped: false, current: null, selection: [], files: [], results: {} }),
  toggleSwapped: () => set((s) => ({ swapped: !s.swapped })),
  select: (current) => set((s) => (s.current === current ? s : { current })),
  choose: (selection) => set({ selection }),
  refresh: () => set((s) => ({ current: null, selection: [], reloads: s.reloads + 1 })),
}));

export function jumpToComparisonSource() {
  jumpToSource(useCompareTool.getState().current);
}

function jumpToSource(current: ComparisonFile | null) {
  if (!current || current.kind === "deleted") return;
  void maybeEditorService()?.openFile(repositoryPath(current.root, current.path), { focus: true });
}

let disposeCompareWindow: (() => void) | null = null;

function ensureCompareWindow() {
  disposeCompareWindow ??= registerToolWindow({
    id: "compare",
    title: "Compare",
    icon: "diff",
    anchor: "left",
    order: 2,
    component: CompareToolWindow,
    headerContent: CompareTabs,
    tabsReplaceTitle: true,
    useBadge: () => useCompareTool((s) => s.tabs.length || null),
  });
}

function disposeCompareWindowNow() {
  hideToolWindow("compare");
  disposeCompareWindow?.();
  disposeCompareWindow = null;
}

/** Worktree diff of `rev` in the sidebar's Compare tool window (no dialog). */
export function showWorktreeComparison(rev: string, label: string, repositories?: readonly string[]) {
  // Keep the repository the comparison was opened in: Refresh and tab switches reload the list.
  const repo = repositories ? undefined : currentRepo();
  useCompareTool.getState().show({ rev, label }, null, repositories, undefined, repo);
  ensureCompareWindow();
  showToolWindow("compare", true);
}

/** Branch/revision comparison as a tab of the Compare tool window (folder/multi-selection scope included). */
export function showComparisonTab(from: Revision, to: Revision | null, scope?: ScopedComparison, repo?: string | null) {
  useCompareTool.getState().show(from, to, scope?.repositories ?? undefined, scope, repo);
  ensureCompareWindow();
  showToolWindow("compare", true);
}

// The comparisons belong to a project: a switch closes the tabs and the stripe button with them.
useProject.subscribe((current, previous) => {
  if (current.project !== previous.project) {
    useCompareTool.setState({
      tabs: [],
      activeId: null,
      swapped: false,
      current: null,
      selection: [],
      files: [],
      results: {},
    });
    disposeCompareWindowNow();
  }
});

function openComparisonSwaps(
  tabs: readonly OpenEditorTab[],
  files: readonly ComparisonFile[],
  from: Revision,
  to: Revision | null,
  prevSwapped: boolean,
  nextSwapped: boolean,
): { closeKey: string; next: DiffData }[] {
  if (!files.length || !tabs.length) return [];
  const prevItems = files.map((file) => comparisonDiffData(file, from, to, prevSwapped));
  const nextItems = files.map((file) => comparisonDiffData(file, from, to, nextSwapped));
  const byKey = new Map<string, { next: DiffData; nextKey: string }>();
  for (const [index, prev] of prevItems.entries()) {
    const next = withChain(nextItems, index);
    byKey.set(diffInput(prev).key, { next, nextKey: diffInput(next).key });
  }
  const combinedPrevKey = prevItems.length >= 2 ? combinedDiffInput({ items: prevItems }).key : null;
  const combinedNextKey = nextItems.length >= 2 ? combinedDiffInput({ items: nextItems }).key : null;
  const swaps: { closeKey: string; next: DiffData }[] = [];
  // openTabs() lists the most recently active tab first; flip background tabs before the active one.
  for (const { input } of [...tabs].reverse()) {
    if (input.kind === DIFF_KIND) {
      const match = byKey.get(input.key);
      if (match && match.nextKey !== input.key) swaps.push({ closeKey: input.key, next: match.next });
    } else if (
      input.kind === COMBINED_DIFF_KIND &&
      combinedPrevKey &&
      combinedNextKey &&
      combinedNextKey !== combinedPrevKey &&
      input.key === combinedPrevKey
    ) {
      const { reveal, revealKey } = input.data as CombinedDiffData;
      const shown = shownDiffKey(input) ?? revealKey;
      const at = prevItems.findIndex((item) => (shown ? diffInput(item).key === shown : item.path === reveal));
      swaps.push({ closeKey: input.key, next: withChain(nextItems, Math.max(0, at)) });
    }
  }
  return swaps;
}

export function swapComparisonSides() {
  const { activeId, tabs: comparisons, files, swapped, toggleSwapped } = useCompareTool.getState();
  const active = comparisons.find((tab) => tab.id === activeId);
  if (!active) return;
  const prevSwapped = swapped;
  const nextSwapped = !swapped;
  toggleSwapped();
  const editor = maybeEditorService();
  const tabs = editor?.openTabs?.();
  if (!editor || !tabs?.length) return;
  const swaps = openComparisonSwaps(tabs, files, active.from, active.to, prevSwapped, nextSwapped);
  if (!swaps.length) return;
  const targetId = active.id;
  void (async () => {
    for (const { closeKey, next } of swaps) {
      if (useCompareTool.getState().activeId !== targetId || useCompareTool.getState().swapped !== nextSwapped) return;
      // oxlint-disable-next-line no-await-in-loop -- preserve active-tab order (background tabs first, active tab last)
      await openVcsDiff(next, { focus: false });
      if (useCompareTool.getState().activeId === targetId && useCompareTool.getState().swapped === nextSwapped) {
        // oxlint-disable-next-line no-await-in-loop -- close each replaced tab only after its replacement opens
        await editor.closeInput?.(closeKey);
      }
    }
  })().catch((error) => notifications().notify({ level: "error", title: "Could not show diff", body: String(error) }));
}

/** Content tabs rendered in the Compare tool window header row (#9418). */
export function CompareTabs() {
  const tabs = useCompareTool((s) => s.tabs);
  const activeId = useCompareTool((s) => s.activeId);
  const activate = useCompareTool((s) => s.activate);
  const closeTab = useCompareTool((s) => s.closeTab);
  const active = tabs.find((tab) => tab.id === activeId) ?? null;
  if (!active) return null;
  return (
    <Tabs
      variant="compact"
      className={styles.compareHeaderTabs}
      aria-label="Comparisons"
      items={tabs.map((tab) => ({
        id: String(tab.id),
        label: tab.title,
        verbatim: true,
        tooltip: tab.title,
        closable: true,
      }))}
      activeId={String(active.id)}
      onSelect={(id) => activate(Number(id))}
      onClose={(id) => closeTab(Number(id))}
      onContextMenu={(id, e) => {
        const tab = tabs.find((t) => t.id === Number(id));
        if (!tab) return;
        showContextMenu(e, [
          { id: "close", label: "Close Tab", run: () => closeTab(tab.id) },
          { id: "closeAll", label: "Close All Tabs", run: () => tabs.forEach((t) => closeTab(t.id)) },
          {
            id: "closeOthers",
            label: "Close Other Tabs",
            disabled: tabs.length < 2,
            run: () => tabs.forEach((t) => t.id !== tab.id && closeTab(t.id)),
          },
        ]);
      }}
    />
  );
}

/** Key of the diff `input` shows: a diff tab's own, or that of the file an all-in-one diff is at. */
function shownDiffKey(input: EditorInput): string | undefined {
  if (input.kind === DIFF_KIND) return input.key;
  return input.kind === COMBINED_DIFF_KIND ? useCombinedDiffFile.getState()[input.key]?.diff : undefined;
}

/** The file of a comparison whose diff is `input`, with the comparison's current side order. */
export function comparisonFileForInput(
  files: readonly ComparisonFile[],
  input: EditorInput | null | undefined,
  from: Revision,
  to: Revision | null,
  swapped: boolean,
): ComparisonFile | null {
  const shown = input && shownDiffKey(input);
  if (!shown) return null;
  return files.find((file) => diffInput(comparisonDiffData(file, from, to, swapped)).key === shown) ?? null;
}

export function CompareToolWindow() {
  const tabs = useCompareTool((s) => s.tabs);
  const activeId = useCompareTool((s) => s.activeId);
  const swapped = useCompareTool((s) => s.swapped);
  const current = useCompareTool((s) => s.current);
  const selection = useCompareTool((s) => s.selection);
  const choose = useCompareTool((s) => s.choose);
  const files = useCompareTool((s) => s.files);
  const select = useCompareTool((s) => s.select);
  const close = useCompareTool((s) => s.close);
  const results = useCompareTool((s) => s.results);
  const setResult = useCompareTool((s) => s.setResult);
  const active = tabs.find((tab) => tab.id === activeId) ?? null;
  const diffRoot = useRef<HTMLDivElement>(null);
  const reloads = useCompareTool((s) => s.reloads);
  const refresh = useCompareTool((s) => s.refresh);
  const handleFiles = useCallback((files: readonly ComparisonFile[]) => {
    useCompareTool.setState({ files });
  }, []);
  // The tree follows the active diff tab as it changes (another diff tab, F7 to the next file, in an
  // all-in-one diff too).
  useEffect(() => {
    const follow = (input: EditorInput | null) => {
      if (!active) return;
      const file = comparisonFileForInput(files, input, active.from, active.to, swapped);
      if (file) select(file);
    };
    const activeInput = () => maybeEditorService()?.activeInput?.() ?? null;
    follow(activeInput());
    const offInput = maybeEditorService()?.onActiveInputChange?.(follow);
    const offFile = useCombinedDiffFile.subscribe((shown, before) => {
      const input = activeInput();
      if (input && shown[input.key]?.diff !== before[input.key]?.diff) follow(input);
    });
    return () => {
      offInput?.();
      offFile();
    };
  }, [active, files, swapped, select]);

  useEffect(() => {
    setContext("vcsCompareOpen", active !== null);
    return () => {
      setContext("vcsCompareOpen", false);
      setContext("vcsCompareFocus", false);
    };
  }, [active]);
  if (!active) return null;
  // Against the working tree only: the selected files take their content from the compared revision.
  const getFiles = async (chosen: readonly ComparisonFile[]) => {
    if (!chosen.length || !(await getFilesFromRevision(selectionRevisionFiles(chosen)))) return;
    refresh();
  };
  const toGet = selection.length ? selection : current ? [current] : [];
  const showDiff = (data: DiffData, tab = false) => {
    void (tab ? openDiff(data) : openVcsDiff(data)).catch((error) =>
      notifications().notify({ level: "error", title: "Could not show diff", body: String(error) }),
    );
  };
  const getItem = (chosen: readonly ComparisonFile[]): MenuItem => ({
    label: "Get",
    icon: "download",
    run: () => void getFiles(chosen),
  });
  const fileMenu = (file: ComparisonFile, diff: () => DiffData, chosen: readonly ComparisonFile[]): MenuItem[] => {
    const path = repositoryPath(file.root, file.path);
    const items: MenuItem[] = [
      { label: "Show Diff", icon: "diff", shortcut: shortcutLabel("vcs.showDiff"), run: () => showDiff(diff()) },
      { label: "Show Diff in a New Tab", icon: "diff", run: () => showDiff(diff(), true) },
      {
        label: "Jump to Source",
        icon: "edit-source",
        shortcut: shortcutLabel("diff.jumpToSource"),
        disabled: file.kind === "deleted",
        run: () => jumpToSource(file),
      },
      { label: "Copy Path", icon: "copy", run: () => void writeClipboardText(path) },
      { label: "Copy File Name", icon: "copy", run: () => void writeClipboardText(baseName(path)) },
    ];
    if (file.root && vcsKindOf(file.root) === "git") {
      items.push({
        label: "Create Patch…",
        icon: "file-patch",
        run: () => showCreatePatchForComparison(file, active.to?.rev ?? null, swapped),
      });
    }
    if (!active.to) items.push(getItem(chosen));
    return items;
  };
  const handleClose = () => {
    close();
    disposeCompareWindowNow();
  };
  return (
    <div
      className={styles.comparisonWindow}
      ref={diffRoot}
      onFocusCapture={() => setContext("vcsCompareFocus", true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setContext("vcsCompareFocus", false);
      }}
    >
      <Toolbar className={styles.compareToolActions} aria-label="Comparison actions">
        <IconButton icon="refresh" title="Refresh" action="vcs.compare.refresh" size="small" />
        <IconButton
          icon="diff"
          title="Show Diff"
          shortcut={shortcutLabel("vcs.showDiff")}
          size="small"
          disabled={!files.length}
          onClick={() => void focusedDiffSource(diffRoot.current)?.show?.()}
        />
        <IconButton
          icon="edit"
          title="Jump to Source"
          shortcut={shortcutLabel("diff.jumpToSource")}
          size="small"
          disabled={!current || current.kind === "deleted"}
          onClick={jumpToComparisonSource}
        />
        {!active.to && (
          <IconButton
            icon="download"
            title="Get"
            size="small"
            disabled={!toGet.length}
            onClick={() => void getFiles(toGet)}
          />
        )}
        <IconButton
          icon="swap-panels"
          title="Swap Sides"
          shortcut={shortcutLabel("diff.swapSides")}
          size="small"
          pressed={swapped}
          onClick={swapComparisonSides}
        />
        <IconButton icon="close" title="Close" size="small" onClick={handleClose} />
      </Toolbar>
      <div className={styles.comparisonWindowBody}>
        <ChangesBetweenDialog
          key={active.id}
          from={active.from}
          to={active.to}
          scope={active.scope}
          repositories={active.repositories}
          repo={active.repo}
          native
          listOnly
          swapped={swapped}
          cached={results[active.id] ?? null}
          onResult={(result) => setResult(active.id, result)}
          refreshToken={reloads}
          onSelect={select}
          selected={current}
          onFiles={handleFiles}
          diffRoot={diffRoot}
          onShowDiff={showDiff}
          fileMenu={fileMenu}
          selectionMenu={active.to ? undefined : (chosen) => [getItem(chosen)]}
          onSelectFiles={choose}
          onClose={handleClose}
        />
      </div>
    </div>
  );
}

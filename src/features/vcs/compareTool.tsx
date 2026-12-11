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
import { useCallback, useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { Button, Tabs, showContextMenu } from "@/ui";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { maybeEditorService, notifications, registerToolWindow, type OpenEditorTab } from "@/workbench/contributions";
import { showToolWindow } from "@/workbench/toolwindows/store";
import { COMBINED_DIFF_KIND, type CombinedDiffData } from "./allInOneDiff";
import { combinedDiffInput, DIFF_KIND, diffInput, openVcsDiff, withChain, type DiffData } from "./diffInput";
import { getFilesFromRevision } from "./logChanges";
import {
  ChangesBetweenDialog,
  comparisonDiffData,
  comparisonRevisionFiles,
  type ComparisonFile,
  type Revision,
  type ScopedComparison,
} from "./operations";
import { repositoryPath } from "./repositoryPaths";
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
}

export const useCompareTool = create<CompareToolState>()((set) => ({
  tabs: [],
  activeId: null,
  swapped: false,
  current: null,
  show: (from, to, repositories, scope, repo) =>
    set((s) => {
      const id = (s.tabs.at(-1)?.id ?? 0) + 1;
      return {
        tabs: [...s.tabs, { id, title: comparisonTitle(from, to), from, to, repositories, scope, repo }],
        activeId: id,
        swapped: false,
        current: null,
      };
    }),
  activate: (activeId) => set({ activeId }),
  closeTab: (id) => {
    const { tabs, activeId } = useCompareTool.getState();
    const next = tabs.filter((tab) => tab.id !== id);
    set({
      tabs: next,
      activeId: next.length ? (id === activeId ? next.at(-1)!.id : activeId) : null,
      ...(next.length ? {} : { swapped: false, current: null }),
    });
    if (!next.length) disposeCompareWindowNow();
  },
  close: () => set({ tabs: [], activeId: null, swapped: false, current: null }),
  toggleSwapped: () => set((s) => ({ swapped: !s.swapped })),
  select: (current) => set({ current }),
}));

let disposeCompareWindow: (() => void) | null = null;

function ensureCompareWindow() {
  disposeCompareWindow ??= registerToolWindow({
    id: "compare",
    title: "Compare",
    icon: "diff",
    anchor: "left",
    order: 2,
    component: CompareToolWindow,
    useBadge: () => useCompareTool((s) => s.tabs.length || null),
  });
}

function disposeCompareWindowNow() {
  disposeCompareWindow?.();
  disposeCompareWindow = null;
}

/** Worktree diff of `rev` in the sidebar's Compare tool window (no dialog). */
export function showWorktreeComparison(rev: string, label: string, repositories?: readonly string[]) {
  useCompareTool.getState().show({ rev, label }, null, repositories);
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
    useCompareTool.setState({ tabs: [], activeId: null, swapped: false, current: null });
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
      const reveal = (input.data as CombinedDiffData).reveal;
      const at = Math.max(
        0,
        nextItems.findIndex((item) => item.path === reveal),
      );
      swaps.push({ closeKey: input.key, next: withChain(nextItems, at) });
    }
  }
  return swaps;
}

export function CompareToolWindow() {
  const tabs = useCompareTool((s) => s.tabs);
  const activeId = useCompareTool((s) => s.activeId);
  const swapped = useCompareTool((s) => s.swapped);
  const current = useCompareTool((s) => s.current);
  const activate = useCompareTool((s) => s.activate);
  const closeTab = useCompareTool((s) => s.closeTab);
  const toggleSwapped = useCompareTool((s) => s.toggleSwapped);
  const select = useCompareTool((s) => s.select);
  const close = useCompareTool((s) => s.close);
  const active = tabs.find((tab) => tab.id === activeId) ?? null;
  const filesRef = useRef<readonly ComparisonFile[]>([]);
  // Bumped after Get so the list reloads without the files that now match the revision.
  const [reloads, setReloads] = useState(0);
  const handleFiles = useCallback((files: readonly ComparisonFile[]) => {
    filesRef.current = files;
  }, []);
  useEffect(() => {
    filesRef.current = [];
  }, [active?.id]);
  if (!active) return null;
  const jumpToSource = () => {
    if (!current || current.kind === "deleted") return;
    void maybeEditorService()?.openFile(repositoryPath(current.root, current.path), { focus: true });
  };
  // Against the working tree only: the selected file takes its content from the compared revision.
  const getFile = async () => {
    if (!current || !(await getFilesFromRevision(comparisonRevisionFiles(current)))) return;
    select(null);
    setReloads((n) => n + 1);
  };
  const showDiff = (data: DiffData) => {
    void openVcsDiff(data).catch((error) =>
      notifications().notify({ level: "error", title: "Could not show diff", body: String(error) }),
    );
  };
  const handleSwapSides = () => {
    const prevSwapped = swapped;
    const nextSwapped = !swapped;
    toggleSwapped();
    const editor = maybeEditorService();
    const tabs = editor?.openTabs?.();
    if (!editor || !tabs?.length) return;
    const swaps = openComparisonSwaps(tabs, filesRef.current, active.from, active.to, prevSwapped, nextSwapped);
    if (!swaps.length) return;
    const targetId = active.id;
    void (async () => {
      for (const { closeKey, next } of swaps) {
        if (useCompareTool.getState().activeId !== targetId || useCompareTool.getState().swapped !== nextSwapped)
          return;
        // oxlint-disable-next-line no-await-in-loop -- preserve active-tab order (background tabs first, active tab last)
        await openVcsDiff(next, { focus: false });
        if (useCompareTool.getState().activeId === targetId && useCompareTool.getState().swapped === nextSwapped) {
          // oxlint-disable-next-line no-await-in-loop -- close each replaced tab only after its replacement opens
          await editor.closeInput?.(closeKey);
        }
      }
    })().catch((error) =>
      notifications().notify({ level: "error", title: "Could not show diff", body: String(error) }),
    );
  };
  const handleClose = () => {
    close();
    disposeCompareWindowNow();
  };
  return (
    <div className={styles.comparisonWindow}>
      <Tabs
        variant="compact"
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
      <div className={styles.compareToolbar}>
        <Button size="small" onClick={jumpToSource} disabled={!current || current.kind === "deleted"}>
          Jump to Source
        </Button>
        {!active.to && (
          <Button size="small" onClick={() => void getFile()} disabled={!current}>
            Get
          </Button>
        )}
        <Button size="small" variant={swapped ? "primary" : "secondary"} onClick={handleSwapSides}>
          Swap Sides
        </Button>
      </div>
      <div className={styles.comparisonWindowBody}>
        <ChangesBetweenDialog
          key={`${active.id}:${reloads}`}
          from={active.from}
          to={active.to}
          scope={active.scope}
          repositories={active.repositories}
          repo={active.repo ?? undefined}
          native
          listOnly
          swapped={swapped}
          onSelect={select}
          onFiles={handleFiles}
          onShowDiff={showDiff}
          onClose={handleClose}
        />
      </div>
    </div>
  );
}

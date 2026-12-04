import { useCallback, useEffect, useRef } from "react";
import { create } from "zustand";
import { isClassFile } from "@/platform/classFiles";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { Button } from "@/ui";
import {
  editorService,
  maybeEditorService,
  notifications,
  registerToolWindow,
  type OpenEditorTab,
} from "@/workbench/contributions";
import { hideToolWindow, isToolWindowVisible, showToolWindow } from "@/workbench/toolwindows/store";
import { COMBINED_DIFF_KIND, type CombinedDiffData } from "./allInOneDiff";
import { combinedDiffInput, DIFF_KIND, diffInput, openVcsDiff, withChain, type DiffData } from "./diffInput";
import {
  ChangesBetweenDialog,
  comparisonDiffData,
  type ComparisonFile,
  type Revision,
  type RevisionComparisonData,
} from "./operations";
import { repositoryPath } from "./repositoryPaths";
import styles from "./common.module.css";

type CompareTarget =
  | (RevisionComparisonData & { repositories?: never })
  | { from: Revision; to: null; repositories?: readonly string[]; repo?: never };

interface CompareToolState {
  target: (CompareTarget & { id: number }) | null;
  swapped: boolean;
  current: ComparisonFile | null;
  show: (target: CompareTarget) => void;
  close: () => void;
  toggleSwapped: () => void;
  select: (file: ComparisonFile | null) => void;
}

let targetId = 0;
export const useCompareTool = create<CompareToolState>()((set) => ({
  target: null,
  swapped: false,
  current: null,
  show: (target) => set({ target: { ...target, id: ++targetId }, swapped: false, current: null }),
  close: () => set({ target: null, swapped: false, current: null }),
  toggleSwapped: () => set((s) => ({ swapped: !s.swapped })),
  select: (current) => set({ current }),
}));

let disposeCompareWindow: (() => void) | null = null;

function ensureCompareWindow() {
  if (disposeCompareWindow) return;
  const unregister = registerToolWindow({
    id: "compare",
    title: "Compare",
    icon: "diff",
    anchor: "left",
    order: 2,
    component: CompareToolWindow,
  });
  const stopProject = useProject.subscribe((s, previous) => {
    if (s.project !== previous.project && useCompareTool.getState().target?.to) closeCompareWindow();
  });
  disposeCompareWindow = () => {
    stopProject();
    unregister();
  };
}

function closeCompareWindow() {
  hideToolWindow("compare");
  useCompareTool.getState().close();
  disposeCompareWindow?.();
  disposeCompareWindow = null;
}

function showComparison(target: CompareTarget) {
  useCompareTool.getState().show(target);
  ensureCompareWindow();
  showToolWindow("compare", true);
}

function openComparisonSwaps(
  tabs: readonly OpenEditorTab[],
  files: readonly ComparisonFile[],
  { from, to, repo }: CompareTarget,
  prevSwapped: boolean,
): { closeKey: string; next: DiffData }[] {
  if (!files.length || !tabs.length) return [];
  const prevItems = files.map((file) => comparisonDiffData(file, from, to, prevSwapped, repo));
  const nextItems = files.map((file) => comparisonDiffData(file, from, to, !prevSwapped, repo));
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

/** Worktree diff of `rev` in the sidebar's Compare tool window (no dialog). */
export function showWorktreeComparison(rev: string, label: string, repositories?: readonly string[]) {
  showComparison({ from: { rev, label }, to: null, repositories });
}

export function showRevisionComparison(data: RevisionComparisonData) {
  showComparison(data);
  if (!isToolWindowVisible("compare")) {
    closeCompareWindow();
    throw new Error(tx("Could not open comparison"));
  }
}

export function CompareToolWindow() {
  const target = useCompareTool((s) => s.target);
  const swapped = useCompareTool((s) => s.swapped);
  const current = useCompareTool((s) => s.current);
  const toggleSwapped = useCompareTool((s) => s.toggleSwapped);
  const select = useCompareTool((s) => s.select);
  const filesRef = useRef<readonly ComparisonFile[]>([]);
  const handleFiles = useCallback((files: readonly ComparisonFile[]) => {
    filesRef.current = files;
  }, []);
  useEffect(() => {
    filesRef.current = [];
  }, [target?.id]);
  if (!target) return null;
  const jumpToSource = (file: ComparisonFile | null) => {
    if (!file || file.kind === "deleted") return;
    void maybeEditorService()?.openFile(repositoryPath(file.root, file.path), { focus: true });
  };
  const reportDiffError = (error: unknown) => {
    notifications().notify({ level: "error", title: "Could not show diff", body: String(error) });
  };
  const handleSwapSides = () => {
    const nextSwapped = !swapped;
    toggleSwapped();
    const editor = maybeEditorService();
    const tabs = editor?.openTabs?.();
    if (!editor || !tabs?.length) return;
    // The comparison panel refreshes its preview after the swap.
    const previewKey = target.to ? editor.activeInput?.({ previewOnly: true })?.key : undefined;
    const swaps = openComparisonSwaps(
      tabs.filter(({ input }) => input.key !== previewKey),
      filesRef.current,
      target,
      swapped,
    );
    if (!swaps.length) return;
    const targetId = target.id;
    void (async () => {
      for (const { closeKey, next } of swaps) {
        if (useCompareTool.getState().target?.id !== targetId || useCompareTool.getState().swapped !== nextSwapped)
          return;
        // oxlint-disable-next-line no-await-in-loop -- preserve active-tab order (background tabs first, active tab last)
        await openVcsDiff(next, { focus: false });
        if (useCompareTool.getState().target?.id === targetId && useCompareTool.getState().swapped === nextSwapped) {
          // oxlint-disable-next-line no-await-in-loop -- close each replaced tab only after its replacement opens
          await editor.closeInput?.(closeKey);
        }
      }
    })().catch(reportDiffError);
  };
  const showDiff = (data: DiffData) => void openVcsDiff(data).catch(reportDiffError);
  const previewDiff = async (data: DiffData) => {
    if (useCompareTool.getState().target !== target || useProject.getState().opening) return;
    try {
      const input = diffInput(data);
      // The editor routes a .class file path to decompilation; the diff itself still has both revisions' paths.
      if (isClassFile(data.path)) delete input.path;
      await editorService().openInput(input, { preview: true, focus: false });
    } catch (error) {
      if (useCompareTool.getState().target === target && !useProject.getState().opening) reportDiffError(error);
    }
  };
  return (
    <div className={styles.comparisonWindow}>
      <div className={styles.compareToolbar}>
        <Button size="small" onClick={() => jumpToSource(current)} disabled={!current || current.kind === "deleted"}>
          Jump to Source
        </Button>
        <Button size="small" variant={swapped ? "primary" : "secondary"} onClick={handleSwapSides}>
          Swap Sides
        </Button>
      </div>
      <div className={styles.comparisonWindowBody}>
        <ChangesBetweenDialog
          key={target.id}
          from={target.from}
          to={target.to}
          repositories={target.repositories}
          repo={target.repo}
          native
          listOnly
          swapped={swapped}
          onSelect={select}
          onFiles={handleFiles}
          onShowDiff={showDiff}
          onPreviewDiff={target.to ? previewDiff : undefined}
          onJumpToSource={target.to ? jumpToSource : undefined}
          onClose={closeCompareWindow}
        />
      </div>
    </div>
  );
}

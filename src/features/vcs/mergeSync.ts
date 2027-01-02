/**
 * Keeps open three-way merge editor tabs in step with VCS status: closes unmounted
 * (background) merge tabs when their file is no longer conflicted, and lets mounted
 * `MergeEditor` instances detect external resolution while preserving unsaved edits.
 */
import type { EditorState } from "@codemirror/state";
import type { MergeSides } from "@/bindings";
import { setContext } from "@/platform/context";
import type { MergeIgnore } from "./mergeOptions";
import { maybeEditorService } from "@/workbench/contributions";
import { MERGE_KIND, type MergeData } from "./mergeKind";
import { effectiveKind, stripSlash } from "./model";
import { repoOf, useVcs, type VcsState } from "./store";

export interface LoadedMergeState {
  ours: string;
  theirs: string;
  base: string | null;
  sides: MergeSides;
}

interface MergeDraft {
  versions: LoadedMergeState;
  ignore: MergeIgnore;
  resolveImports: boolean;
  result: EditorState;
}

// The tab owns the draft even when the workbench has unmounted its panes.
const drafts = new Map<string, MergeDraft>();
export const mergeDraft = (key: string) => drafts.get(key);

export function setMergeDraft(key: string, draft: MergeDraft | null) {
  if (draft) drafts.set(key, draft);
  else drafts.delete(key);
  setContext("unsavedMergeResult", drafts.size > 0);
}

const mountedMergeCounts = new Map<string, number>();

/** Tracks a mounted `MergeEditor` tab so background cleanup defers to it. */
export function trackMountedMergeEditor(key: string): () => void {
  mountedMergeCounts.set(key, (mountedMergeCounts.get(key) ?? 0) + 1);
  return () => {
    const next = (mountedMergeCounts.get(key) ?? 1) - 1;
    if (next > 0) mountedMergeCounts.set(key, next);
    else mountedMergeCounts.delete(key);
  };
}

export type VcsConflictState = "conflicted" | "resolved" | "unknown";

/**
 * Returns whether VCS status is loaded for `path`'s active repository and reports
 * `path` as conflicted, resolved, or unknown (before status loads or when the
 * repository is unavailable, so transient states never falsely change a merge tab).
 */
export function conflictStateInVcs(
  state: Pick<VcsState, "available" | "statusLoaded" | "roots" | "byPath">,
  path: string,
): VcsConflictState {
  if (!state.available || !state.statusLoaded) return "unknown";
  const norm = stripSlash(path);
  if (!repoOf(norm, state.roots)) return "unknown";
  const file = state.byPath.get(norm);
  return file && effectiveKind(file) === "conflicted" ? "conflicted" : "resolved";
}

/** Whether VCS status is loaded for `path`'s active repository and no longer reports a conflict. */
export function isConflictResolvedInVcs(
  state: Pick<VcsState, "available" | "statusLoaded" | "roots" | "byPath">,
  path: string,
): boolean {
  return conflictStateInVcs(state, path) === "resolved";
}

/** Closes background (unmounted) merge tabs once VCS reports their conflict is gone. */
export function installMergeTabSync(): () => void {
  const closing = new Set<string>();
  const sync = (state: VcsState) => {
    if (!state.available || !state.statusLoaded) return;
    const editor = maybeEditorService();
    if (!editor?.openTabs || !editor.closeInput) return;
    for (const tab of editor.openTabs()) {
      if (tab.input.kind !== MERGE_KIND) continue;
      const key = tab.input.key;
      if (mountedMergeCounts.has(key) || drafts.has(key) || closing.has(key)) continue;
      const path = tab.input.path ?? (tab.input.data as MergeData | undefined)?.path;
      if (!path || !isConflictResolvedInVcs(state, path)) continue;
      closing.add(key);
      void Promise.resolve(editor.closeInput(key)).finally(() => closing.delete(key));
    }
  };
  sync(useVcs.getState());
  return useVcs.subscribe((next, prev) => {
    if (next.root !== prev.root && drafts.size) {
      drafts.clear();
      setContext("unsavedMergeResult", false);
    }
    if (
      next.byPath !== prev.byPath ||
      next.roots !== prev.roots ||
      next.statusLoaded !== prev.statusLoaded ||
      next.available !== prev.available
    ) {
      sync(next);
    }
  });
}

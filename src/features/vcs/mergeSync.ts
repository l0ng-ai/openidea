/**
 * Keeps open three-way merge editor tabs in step with VCS status: closes unmounted
 * (background) merge tabs when their file is no longer conflicted, and lets mounted
 * `MergeEditor` instances detect external resolution while preserving unsaved edits.
 */
import { maybeEditorService } from "@/workbench/contributions";
import { MERGE_KIND, type MergeData } from "./mergeKind";
import { effectiveKind, stripSlash } from "./model";
import { repoOf, useVcs, type VcsState } from "./store";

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

/**
 * Whether VCS status is loaded for `path`'s active repository and no longer reports
 * `path` as conflicted. Returns false before status loads or when the repository is
 * unavailable so transient states never falsely close a merge tab.
 */
export function isConflictResolvedInVcs(
  state: Pick<VcsState, "available" | "statusLoaded" | "roots" | "byPath">,
  path: string,
): boolean {
  if (!state.available || !state.statusLoaded) return false;
  const norm = stripSlash(path);
  if (!repoOf(norm, state.roots)) return false;
  const file = state.byPath.get(norm);
  return !file || effectiveKind(file) !== "conflicted";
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
      if (mountedMergeCounts.has(key) || closing.has(key)) continue;
      const path = tab.input.path ?? (tab.input.data as MergeData | undefined)?.path;
      if (!path || !isConflictResolvedInVcs(state, path)) continue;
      closing.add(key);
      void Promise.resolve(editor.closeInput(key)).finally(() => closing.delete(key));
    }
  };
  sync(useVcs.getState());
  return useVcs.subscribe((next, prev) => {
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

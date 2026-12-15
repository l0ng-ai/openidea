import { create } from "zustand";
import type { FileStatus } from "@/bindings";
import { type DiffData, withChain, workingDiffData } from "./diffInput";

/** The changes trees whose selection an embedded diff preview shows. */
export type PreviewTree = "commit" | "local" | "dialog";

interface ChangesPreviewState {
  /** Each tree's files in tree order: the preview's F7 chain. */
  files: Partial<Record<PreviewTree, readonly string[]>>;
  /** A file the preview moved to past its first or last difference, for the tree to select. */
  moved: { tree: PreviewTree; path: string; seq: number } | null;
}

export const useChangesPreview = create<ChangesPreviewState>(() => ({ files: {}, moved: null }));

/** Called by a changes tree when its files or their order change. */
export function publishPreviewFiles(tree: PreviewTree, paths: readonly string[] | undefined) {
  const current = useChangesPreview.getState().files[tree];
  const same = current && paths && current.length === paths.length && current.every((p, i) => p === paths[i]);
  if (same || (!current && !paths)) return;
  useChangesPreview.setState((s) => ({ files: { ...s.files, [tree]: paths } }));
}

/** Asks `tree` to select `path`, the file the preview moved to. */
export function selectPreviewFile(tree: PreviewTree, path: string) {
  useChangesPreview.setState((s) => ({ moved: { tree, path, seq: (s.moved?.seq ?? 0) + 1 } }));
}

/**
 * The preview of the working file `path`, with the tree's other files as its chain: as in
 * IDEA's changes view preview, F7 (Shift+F7) past the last (first) difference goes on to the
 * next (previous) file and selects it in the tree. `moved` is the neighbour the diff moved
 * to, which carries the difference to reveal.
 */
export function previewDiffData(
  path: string,
  files: readonly string[] | undefined,
  moved: DiffData | null,
  status: readonly FileStatus[],
): DiffData | null {
  // The shared selection can outlive a file removed from this tree by a commit.
  const index = files ? files.indexOf(path) : -1;
  if (files && index < 0) return null;
  const byPath = new Map(status.map((st) => [st.path, st]));
  const diff = (p: string) => workingDiffData(p, undefined, null, byPath.get(p));
  const data = !files || files.length < 2 ? diff(path) : withChain(files.map(diff), index);
  return moved?.path === path && moved.reveal ? { ...data, reveal: moved.reveal } : data;
}

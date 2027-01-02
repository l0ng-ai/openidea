/**
 * All-in-one diff: every file of a change (a commit, the local changes, a comparison) in
 * one scrollable editor tab instead of one tab per file. The diff viewer's settings menu
 * switches it on (Show All Files in One Diff View); diffs of a chain then open this way.
 */
import { create } from "zustand";
import type { DiffData } from "./diffInput";

export const COMBINED_DIFF_KIND = "combined-diff";

export interface CombinedDiffData {
  /** The files, each with its own sides (no chain of their own). */
  items: DiffData[];
  /** Path of the file to scroll to when the tab opens. */
  reveal?: string;
  /** Diff key of the entry to scroll to when several share `reveal` (staged and unstaged). */
  revealKey?: string;
  title?: string;
}

/**
 * The file each shown all-in-one diff is at, by tab key: its diff's key, and the view that set it (a
 * split can show the tab twice). The tab's input stays the same as F7 moves through the files.
 */
export const useCombinedDiffFile = create<Record<string, { diff: string; view: object }>>(() => ({}));

export function setCombinedDiffFile(tab: string, diff: string, view: object) {
  useCombinedDiffFile.setState((s) => (s[tab]?.diff === diff && s[tab].view === view ? s : { [tab]: { diff, view } }));
}

/** `view` closed: forgets the tab's file unless another view of the tab set it since. */
export function clearCombinedDiffFile(tab: string, view: object) {
  const { [tab]: file, ...rest } = useCombinedDiffFile.getState();
  if (file?.view === view) useCombinedDiffFile.setState(rest, true);
}

const KEY = "openidea.diff.allInOne";

export const combinedDiffDocumentOwner = (tab: string, diff: string) => `${tab}\0${diff}`;

/** Whether diffs of several files open as one all-in-one diff (off by default). */
export function allInOneDiff(): boolean {
  try {
    return localStorage.getItem(KEY) === "true";
  } catch {
    return false;
  }
}

export function setAllInOneDiff(on: boolean) {
  try {
    localStorage.setItem(KEY, String(on));
  } catch {
    // Without storage the choice lasts for this tab only.
  }
}

/** The chain of `data` as an all-in-one diff, when that view is on and the chain has several files. */
export function combinedOf(data: DiffData): CombinedDiffData | null {
  if (data.middle || data.embedded || !data.chain || data.chain.length < 2 || !allInOneDiff()) return null;
  return { items: data.chain, reveal: data.path };
}

/**
 * Content tabs of the Commit and Git tool windows. With the non-modal commit interface
 * the Commit window has Commit | Shelf | Stash; with the modal one (no Commit window)
 * the Git window takes them as Local Changes | Shelf | Stash, before Log | Console |
 * Worktrees. "Combine stashes and shelves" makes Shelf and Stash one tab.
 */
import { tx } from "@/platform/i18n";
import type { CommitTab } from "./commitStore";
import type { LogTab } from "./logStore";
import { baseName } from "./model";

export interface ContentTab {
  id: string;
  label: string;
  closable?: boolean;
  /** Count shown after the label (shelves / stashes). */
  count?: number;
}

export interface StashTabsInput {
  combine: boolean;
  shelfCount: number;
  stashCount: number;
  /** The selected tab: an empty Shelf tab stays while it is shown. */
  tab: string;
  isSvnOnly?: boolean;
}

/** The tab a Shelf / Stash request lands on (the combined one when they are combined). */
export function stashTabOf(tab: CommitTab, combine: boolean, isSvnOnly = false): CommitTab {
  if (isSvnOnly) return tab;
  return combine && tab === "shelf" ? "stashes" : tab;
}

/** Shelf and Stash tabs (Shelf only when there are shelves), or the combined one. */
export function stashTabs({ combine, shelfCount, stashCount, tab, isSvnOnly }: StashTabsInput): ContentTab[] {
  if (isSvnOnly) {
    return shelfCount || tab === "shelf" ? [{ id: "shelf", label: "Shelf", count: shelfCount || undefined }] : [];
  }
  if (combine) return [{ id: "stashes", label: "Stashes and Shelves", count: stashCount + shelfCount || undefined }];
  return [
    ...(shelfCount || tab === "shelf" ? [{ id: "shelf", label: "Shelf", count: shelfCount || undefined }] : []),
    { id: "stashes", label: "Stash", count: stashCount || undefined },
  ];
}

/** Title of a log tab of its own. */
export function logTabLabel(t: LogTab): string {
  if (t.kind === "update") return tx`Update Info: ${t.target}`;
  return t.kind === "history" ? tx`History: ${baseName(t.target)}` : tx`Log: ${t.target}`;
}

export interface GitTabsInput extends StashTabsInput {
  /** Modal commit interface: the Git window also shows the local changes, shelves and stashes. */
  modal: boolean;
  logTabs: readonly LogTab[];
  hasSvn?: boolean;
  isSvnOnly?: boolean;
}

export function gitTabs(input: GitTabsInput): ContentTab[] {
  const stash = stashTabs(input);
  return [
    ...(input.modal ? [{ id: "changes", label: "Local Changes" }, ...stash] : []),
    { id: "log", label: input.isSvnOnly ? "Repository" : "Log" },
    ...input.logTabs
      .filter((t) => t.location !== "editor")
      .map((t) => ({ id: t.id, label: logTabLabel(t), closable: true })),
    ...(input.hasSvn
      ? [
          { id: "incoming", label: "Incoming" },
          { id: "workingCopies", label: "Subversion Working Copies Information" },
        ]
      : []),
    { id: "console", label: "Console" },
    ...(input.isSvnOnly ? [] : [{ id: "worktrees", label: "Worktrees" }]),
  ];
}

/** The tab shown for `tab`: a tab no longer listed (the commit interface changed) falls back to the Log. */
export function shownTab(tab: string, tabs: readonly ContentTab[], combine: boolean, isSvnOnly = false): string {
  const id = !isSvnOnly && combine && tab === "shelf" ? "stashes" : tab;
  return tabs.some((t) => t.id === id) ? id : "log";
}

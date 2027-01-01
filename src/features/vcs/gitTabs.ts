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
  /** No Git repository in the project (a Subversion working copy): the Shelf without Stash. */
  noGit?: boolean;
}

/** The tab a Shelf / Stash request lands on (the combined one when they are combined). */
export function stashTabOf(tab: CommitTab, combine: boolean): CommitTab {
  return combine && tab === "shelf" ? "stashes" : tab;
}

/** Shelf and Stash tabs (Shelf only when there are shelves), or the combined one. */
export function stashTabs({ combine, shelfCount, stashCount, tab, noGit }: StashTabsInput): ContentTab[] {
  // Stash is Git's: a project without a Git repository (Subversion working copies) has the Shelf only.
  if (combine && !noGit)
    return [{ id: "stashes", label: "Stashes and Shelves", count: stashCount + shelfCount || undefined }];
  return [
    ...(shelfCount || tab === "shelf" ? [{ id: "shelf", label: "Shelf", count: shelfCount || undefined }] : []),
    ...(noGit ? [] : [{ id: "stashes", label: "Stash", count: stashCount || undefined }]),
  ];
}

/** Title of a log tab of its own. */
export function logTabLabel(t: LogTab): string {
  if (t.kind === "update") return tx`Update Info: ${t.target}`;
  // A worktree's log (an agent task's, opened read-only) names its folder, not its full path.
  if (t.kind === "external") return tx`Log: ${baseName(t.target.replace(/\/+$/, ""))}`;
  if (t.kind !== "history") return tx`Log: ${t.target}`;
  const name = baseName(t.target);
  return t.revision ? tx`History: ${name} (${t.revision.slice(0, 8)})` : tx`History: ${name}`;
}

export interface GitTabsInput extends StashTabsInput {
  /** Modal commit interface: the Git window also shows the local changes, shelves and stashes. */
  modal: boolean;
  logTabs: readonly LogTab[];
  /** The project has a Subversion working copy: its information has a tab, as in IDEA. */
  workingCopies?: boolean;
  /** Project contains at least one Subversion working copy (shows the Incoming tab). */
  hasSvn?: boolean;
  /** Update Info tabs of Subversion updates (their file trees), after the Git ones. */
  svnUpdates?: readonly { id: string; time: string }[];
}

/** The tab title of an update's Update Info, as the Git ones are named. */
function updateInfoLabel(target: string): string {
  return tx`Update Info: ${target}`;
}

/**
 * In IntelliJ's order (`ChangesViewContentManager` weights): Local Changes, Incoming, Shelf,
 * Log, Console, Worktrees; Subversion's working copies after them, then the tabs that can be closed.
 */
export function gitTabs(input: GitTabsInput): ContentTab[] {
  return [
    ...(input.modal ? [{ id: "changes", label: "Local Changes" }] : []),
    ...(input.hasSvn ? [{ id: "incoming", label: "Incoming" }] : []),
    ...(input.modal ? stashTabs(input) : []),
    { id: "log", label: "Log" },
    { id: "console", label: "Console" },
    ...(input.noGit ? [] : [{ id: "worktrees", label: "Worktrees" }]),
    ...(input.workingCopies ? [{ id: "svnInfo", label: "Subversion Working Copies Information" }] : []),
    ...input.logTabs
      .filter((t) => t.location !== "editor")
      .map((t) => ({ id: t.id, label: logTabLabel(t), closable: true })),
    ...(input.hasSvn ? (input.svnUpdates ?? []) : []).map((u) => ({
      id: u.id,
      label: updateInfoLabel(u.time),
      closable: true,
    })),
  ];
}

/** The tab shown for `tab`: a tab no longer listed (the commit interface changed) falls back to the Log. */
export function shownTab(tab: string, tabs: readonly ContentTab[], combine: boolean): string {
  const id = combine && tab === "shelf" ? "stashes" : tab;
  return tabs.some((t) => t.id === id) ? id : "log";
}

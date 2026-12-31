/**
 * Copy Branch Name (IntelliJ's `Vcs.CopyCurrentBranchName`): the current branch of the
 * repository the action applies to, from Search Everywhere, a shortcut or VCS Operations.
 */
import type { Action } from "@/platform/actions";
import { hasPrimaryModifier } from "@/platform/keymap";
import { operationRepo } from "./actions";
import { copyWithHint } from "./copyRepositoryPath";
import { currentRepoRoot, useVcs } from "./store";

/** The checked-out branch of the repository `arg` points at (else the active file's, else the selected one); null when detached. */
export function branchToCopy(arg?: unknown): string | null {
  const repo = operationRepo(arg) ?? currentRepoRoot();
  return (repo && useVcs.getState().heads[repo]?.head) || null;
}

/** Deduplicated branch names passed to `vcs.copySelectedBranchName`, joined by newlines. */
export function selectedBranchNamesToCopy(arg?: unknown): string | null {
  const names =
    typeof arg === "string" ? [arg] : Array.isArray(arg) ? arg.filter((v): v is string => typeof v === "string") : [];
  const unique = [...new Set(names.filter(Boolean))];
  return unique.length ? unique.join("\n") : null;
}

/** Copies the deduplicated branch names in `arg`; the popup shortcut and context menu share it. */
export function copySelectedBranchNames(arg?: unknown): void {
  const text = selectedBranchNamesToCopy(arg);
  if (text) void copyWithHint(text);
}

/** Whether `e` is the copy shortcut (⌘C on macOS, Ctrl+C elsewhere) with no other modifiers. */
export function isCopyBranchShortcut(
  e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
): boolean {
  return hasPrimaryModifier(e) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c";
}

/** The branch name of a Branches popup row; null for groups, actions, repositories and tags. */
export function branchNameOfRow(row: { type: string; branch?: { name: string } } | null | undefined): string | null {
  return (row?.type === "branch" || row?.type === "common") && row.branch ? row.branch.name : null;
}

/** Whether the key event's target is a text field with selected text, where the copy shortcut is the field's own. */
export function textSelectedIn(target: EventTarget | null): boolean {
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)
    return target.selectionStart !== target.selectionEnd;
  if (target instanceof HTMLElement && target.isContentEditable)
    return !!target.ownerDocument.defaultView?.getSelection()?.toString();
  return false;
}

export const copyBranchNameActions: Action[] = [
  {
    id: "vcs.copyBranchName",
    title: "Copy Branch Name",
    category: "Git",
    icon: "copy",
    when: "vcsAvailable",
    keywords: ["git", "branch", "clipboard", "current branch"],
    enabled: ({ arg }) => branchToCopy(arg) != null,
    run: ({ arg }) => {
      const branch = branchToCopy(arg);
      if (branch) void copyWithHint(branch);
    },
  },
  {
    id: "vcs.copySelectedBranchName",
    hidden: true,
    title: "Copy Branch Name",
    category: "Git",
    icon: "copy",
    when: "vcsAvailable",
    enabled: ({ arg }) => selectedBranchNamesToCopy(arg) != null,
    run: ({ arg }) => copySelectedBranchNames(arg),
  },
];

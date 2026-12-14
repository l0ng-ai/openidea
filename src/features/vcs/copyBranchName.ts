/**
 * Copy Branch Name (IntelliJ's `Vcs.CopyCurrentBranchName`): the current branch of the
 * repository the action applies to, from Search Everywhere, a shortcut or VCS Operations.
 */
import type { Action } from "@/platform/actions";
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
    run: ({ arg }) => {
      const text = selectedBranchNamesToCopy(arg);
      if (text) void copyWithHint(text);
    },
  },
];

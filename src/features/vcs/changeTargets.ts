/** What the commit, rollback and add actions apply to; their operations load when one runs. */
import type { CommitApplyKind, FileStatus } from "@/bindings";
import { groupOf, selectionIndex } from "./changes";
import { currentPlan } from "./commitSelection";
import { effectiveKind, stripSlash } from "./model";
import { useVcs } from "./store";

export function firstLine(message: string): string {
  return (
    message
      .split("\n")
      .find((l) => l.trim())
      ?.trim() ?? ""
  );
}

export const KEEP_AMEND_COMMIT = "vcs.keepAmendCommit";

export function selectedApplyOperations(repositories: readonly (string | null)[]) {
  const { root, roots, operations } = useVcs.getState();
  return repositories.flatMap<{ repo: string; op: CommitApplyKind }>((target) => {
    const repo = target ?? roots[0] ?? root;
    const op = repo ? operations[repo] : null;
    return repo && (op === "cherry-pick" || op === "revert") ? [{ repo, op }] : [];
  });
}

export function hasSelectedApplyOperation(): boolean {
  return selectedApplyOperations(currentPlan().repositories).length > 0;
}

/** Files the Rollback action applies to by default. */
export function rollbackCandidates(
  paths?: readonly string[],
  status: readonly FileStatus[] = useVcs.getState().status,
): FileStatus[] {
  const changed = status.filter((f) => {
    const g = groupOf(f);
    return g === "changes" || g === "conflicts";
  });
  if (!paths?.length) return changed;
  const set = new Set(paths.map(stripSlash));
  // A selected change is just that change; other paths are folders and take the changes below them.
  const entries = new Set(status.map((f) => stripSlash(f.path)));
  const folders = [...set].filter((s) => !entries.has(s));
  return changed.filter((f) => {
    const p = stripSlash(f.path);
    return set.has(p) || folders.some((s) => p.startsWith(s + "/"));
  });
}

/**
 * Add to VCS targets: the unversioned files among `paths` or below a selected
 * directory. Tracked changes inside a directory are not staged (unlike `git add -A dir`).
 */
export function addToVcsTargets(paths: readonly string[], status: readonly FileStatus[]): string[] {
  const untracked = status.filter((f) => effectiveKind(f) === "untracked").map((f) => stripSlash(f.path));
  if (!paths.length || !untracked.length) return [];
  const selected = selectionIndex(paths);
  // Preserve selection order, and status order within each selected directory.
  const bySelection: string[][] = [];
  for (const path of untracked) {
    const index = selected(path);
    if (index !== undefined) (bySelection[index] ??= []).push(path);
  }
  return [...new Set(bySelection.flat())];
}

/**
 * Selected paths the Changes list says nothing about: no row for the path itself, below it
 * (a selected folder), or above it (an untracked folder git reports as one entry). These are
 * the clean-tracked ones, and the git-ignored ones that no status row carries.
 */
export function unlistedSelections(paths: readonly string[], status: readonly FileStatus[]): string[] {
  const entries = status.map((f) => stripSlash(f.path));
  return paths.filter((p) => {
    const path = stripSlash(p);
    return !entries.some((e) => e === path || e.startsWith(`${path}/`) || path.startsWith(`${e}/`));
  });
}

/**
 * The git-ignored paths among `selection`, matched against the ignored list, which reports an
 * ignored directory as one entry. Only a directory the user named is force-added: one that merely
 * contains ignored children keeps them out, as `git add` itself does.
 */
export function ignoredAddTargets(selection: readonly string[], ignored: readonly FileStatus[]): string[] {
  const entries = ignored.map((f) => stripSlash(f.path));
  return selection.filter((p) => {
    const path = stripSlash(p);
    return entries.some((e) => path === e || path.startsWith(`${e}/`));
  });
}

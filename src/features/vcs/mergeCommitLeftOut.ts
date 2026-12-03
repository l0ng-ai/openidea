/**
 * Changes left out of a merge commit are recorded there as HEAD has them: the merge counts as
 * done, so merging the branch again does not bring them back.
 */
import type { FileStatus } from "@/bindings";
import { tx } from "@/platform/i18n";
import { ask } from "@/workbench/messages";
import { groupOf } from "./changes";
import { mergeInProgress, partialCommitFiles, type PlannedCommit } from "./commitSelection";
import { useCommit } from "./commitStore";
import { relTo, stripSlash } from "./model";
import { repoOf, useVcs } from "./store";

const SHOWN = 10;

/**
 * Staged files that a commit of `plan` leaves out of a merge, in whole or in part. Files changed
 * only in the working tree are local edits: the merge commit loses nothing without them.
 */
export async function leftOutOfMerge(plan: PlannedCommit): Promise<FileStatus[]> {
  // Git does not amend during a merge, and amending an earlier commit does not conclude it.
  if (useCommit.getState().amend) return [];
  const merging = new Set(plan.repositories.filter(mergeInProgress));
  const incoming = useVcs
    .getState()
    .status.filter((f) => f.staged && groupOf(f) === "changes" && merging.has(repoOf(f.path)));
  const paths = new Set(incoming.map((f) => stripSlash(f.path)));
  const partial = await partialCommitFiles(plan.partial.filter((path) => paths.has(path)));
  const leftOut = new Set([...plan.exclude, ...partial.files.map((f) => f.path)]);
  return incoming.filter((f) => leftOut.has(stripSlash(f.path)));
}

/** IDEA's "Changes Excluded from Merge Commit", with Cancel as the default. */
export async function confirmLeftOutOfMerge(files: readonly FileStatus[]): Promise<boolean> {
  const { root, roots } = useVcs.getState();
  const n = files.length;
  const question =
    n === 1
      ? tx("Are you sure you want to exclude changes in this file from the merge commit?")
      : tx`Are you sure you want to exclude changes in these ${n} files from the merge commit?`;
  const list = files
    .slice(0, SHOWN)
    .map((f) => (roots.length > 1 ? relTo(root ?? "", stripSlash(f.path)) : f.relPath))
    .join("\n");
  const consequence = tx("Git records the branch as merged, so merging it again won't bring these changes in.");
  const { button } = await ask({
    title: "Changes Excluded from Merge Commit",
    body: `${question}\n\n${list}${n > SHOWN ? "\n…" : ""}\n\n${consequence}`,
    icon: "warning",
    width: 480,
    buttons: [
      { id: "commit", label: "Commit Anyway" },
      { id: "cancel", label: "Cancel", primary: true },
    ],
  });
  return button === "commit";
}

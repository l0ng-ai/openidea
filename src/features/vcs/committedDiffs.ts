import { maybeEditorService } from "@/workbench/contributions";
import { DIFF_KIND, type DiffData, type DiffSide } from "./diffInput";
import { stripSlash } from "./model";
import { refreshPathsNow, statusOf } from "./store";

const base = (s: DiffSide) =>
  (s.type === "rev" && !s.svn && (s.rev === "HEAD" || s.rev === ":0")) || (s.type === "text" && !!s.absent);
const local = (s: DiffSide) =>
  s.type === "worktree" || (s.type === "rev" && !s.svn && s.rev === ":0") || (s.type === "text" && !!s.absent);

/** A diff of the file's local changes (HEAD or the index ↔ the working copy or the index), as the Commit window opens it. */
export function isLocalChangesDiff(data: DiffData): boolean {
  return !data.context && !data.embedded && base(data.left) && local(data.right);
}

/**
 * After a commit, closes the local changes diffs of committed files that have no changes left,
 * as IDEA closes its diff preview once a commit leaves nothing to show. Pinned tabs stay open,
 * and so does every other diff (Log, Compare with Branch…).
 */
export async function closeCommittedDiffs(paths: readonly string[]): Promise<void> {
  const editor = maybeEditorService();
  if (!paths.length || !editor?.openTabs || !editor.closeInput) return;
  const committed = new Set(paths.map(stripSlash));
  const tabs = editor
    .openTabs()
    .filter(
      (t) =>
        t.input.kind === DIFF_KIND &&
        !t.pinned &&
        !!t.input.path &&
        committed.has(stripSlash(t.input.path)) &&
        isLocalChangesDiff(t.input.data as DiffData),
    );
  if (!tabs.length) return;
  await refreshPathsNow(tabs.map((t) => t.input.path!));
  for (const t of tabs) {
    // oxlint-disable-next-line no-await-in-loop -- tabs close one at a time, each moving the focus on
    if (!statusOf(t.input.path!)) await editor.closeInput(t.input.key);
  }
}

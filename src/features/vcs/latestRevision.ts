import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { basename } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { committedPath } from "./changes";
import { openVcsDiff } from "./diffInput";
import { hasFileHistory } from "./fileRevisions";
import { errorMessage } from "./ops";
import { repoOf, statusOf } from "./store";

/**
 * Compare with Latest Repository Version: the working file against its version in the tracked
 * branch as last fetched, or against HEAD when the branch tracks none, as in IDEA.
 * `line`: where the diff opens instead of at the first difference.
 */
export async function compareWithLatestRevision(path: string | null | undefined, line?: number) {
  if (!path || !hasFileHistory(path)) return;
  const repo = repoOf(path);
  const inform = (title: string) => notifications().notify({ group: "vcs", level: "info", title });
  try {
    const { upstream, upstreamTracking } = await call(commands.vcsBranchInfo(repo));
    if (!upstream && upstreamTracking) {
      const branch = `${upstreamTracking.remote}/${upstreamTracking.branch}`;
      inform(tx`${branch} is not fetched, or no longer exists`);
      return;
    }
    const rev = upstream ?? "HEAD";
    // A staged rename: the tracked branch has the old name, or already the new one.
    const names = [...new Set([committedPath(statusOf(path), path), path])];
    const entries = await call(commands.vcsDiffEntries(names.map((name) => ({ path: name, rev }))));
    if (repoOf(path) !== repo) return;
    const found = names.find((_, i) => entries[i]);
    if (!found) {
      inform(tx`${basename(path)} does not exist in ${rev}`);
      return;
    }
    await openVcsDiff({
      path,
      left: { type: "rev", rev, label: rev, path: found },
      right: { type: "worktree" },
      line,
    });
  } catch (e) {
    notifications().notify({
      group: "vcs",
      level: "error",
      title: "Cannot compare with the latest repository version",
      body: errorMessage(e),
    });
  }
}

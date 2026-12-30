import type { ProjectInfo } from "@/bindings";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { runGitOperationWith } from "./ops";
import { conflictedFiles, logOf, refreshNow, repoName, repoOf, useVcs, type VcsState } from "./store";

export interface MergeConflictSession {
  roots: readonly string[];
  finish: () => Promise<void>;
}

const sessions = new Map<string, MergeConflictSession>();

export function mergeConflictSession(root: string | null): MergeConflictSession | undefined {
  return root ? sessions.get(root) : undefined;
}

/** A conflicted merge can be finished from Commit, Continue Merge or an external Git client. */
export async function trackMergeCompletion(
  roots: readonly string[],
  project: ProjectInfo,
  onComplete: () => void,
): Promise<MergeConflictSession | null> {
  const isCurrentProject = () => useProject.getState().project === project;
  if (!isCurrentProject() || !roots.length) return null;
  const state = useVcs.getState();
  const candidates = await Promise.all(
    roots.map(async (root) => {
      const before = state.heads[root];
      if (state.operations[root] !== "merge" || !before?.headCommit) return null;
      const target = await call(commands.vcsMergeBase(root, "MERGE_HEAD", "MERGE_HEAD")).catch(() => null);
      return target ? { root, branch: before.head, before: before.headCommit, target } : null;
    }),
  );
  const merges = candidates.filter((merge) => merge !== null);
  if (merges.length !== roots.length || !isCurrentProject()) return null;

  let active = true;
  let finishing: Promise<void> | null = null;
  let autoAttempted = false;
  const finished = new Map<string, string>();
  const hasConflictsInRoots = () =>
    conflictedFiles().some((file) => {
      const repo = repoOf(file.path);
      return repo !== null && roots.includes(repo);
    });
  const notifyCommitted = () => {
    const names = roots.map(repoName).filter(Boolean);
    notifications().notify({
      group: "vcs",
      level: "info",
      key: `vcs.mergeCommitted:${roots.join("\n")}`,
      title: tx("Merge committed"),
      body: names.length > 1 ? names.join(", ") : undefined,
    });
  };
  const runFinish = (auto: boolean): Promise<void> => {
    if (finishing) return finishing;
    finishing = (async () => {
      await refreshNow();
      if (!active) return;
      if (hasConflictsInRoots()) {
        // The status was behind: the merge still commits itself after its last conflict.
        autoAttempted = false;
        return;
      }
      const done = await runGitOperationWith(
        "merge --continue",
        { progress: "Continuing merge", success: null, failure: "Continue Merge failed" },
        async ({ request, output, cancelled }) => {
          for (const { root, branch, before, target } of merges) {
            if (!active || cancelled()) break;
            if (finished.has(root)) continue;
            // oxlint-disable-next-line no-await-in-loop -- merges finish one at a time; active/cancelled/finished state is checked before each
            await call(
              commands.vcsOperation(root, request, { op: "finishMerge", branch, head: before, target }, output()),
            );
            // oxlint-disable-next-line no-await-in-loop -- refresh after each merge so the next iteration observes the updated repository state
            await refreshNow();
          }
          return null;
        },
      );
      if (done && auto) notifyCommitted();
    })().finally(() => {
      finishing = null;
    });
    return finishing;
  };
  const session: MergeConflictSession = {
    roots,
    finish: () => runFinish(false),
  };
  const stop = () => {
    active = false;
    offVcs();
    offProject();
    for (const root of roots) if (sessions.get(root) === session) sessions.delete(root);
  };
  /** Commits an IDE-started merge whose last conflict was resolved (editor Apply, Accept Yours/Theirs…). */
  const autoFinish = (next: VcsState) => {
    if (!active || autoAttempted || finishing) return;
    if (!next.statusLoaded) return;
    if (roots.some((root) => next.operations[root] !== "merge")) return;
    const conflicted = conflictedFiles(next.status).some((file) => {
      const repo = repoOf(file.path, next.roots);
      return repo !== null && roots.includes(repo);
    });
    if (conflicted) return;
    autoAttempted = true;
    void runFinish(true);
  };
  const verify = async () => {
    const matches = await Promise.all(
      merges.map(async ({ root, before, target }) => {
        const commit = finished.get(root);
        if (!commit) return false;
        const [entry] = await logOf(commit, 1, null, root).catch(() => []);
        return entry?.id === commit && entry.parents[0] === before && entry.parents.slice(1).includes(target);
      }),
    );
    if (isCurrentProject() && matches.every(Boolean)) onComplete();
  };
  const observe = (next: VcsState) => {
    for (const { root, branch, before } of merges) {
      const head = next.heads[root];
      const operation = next.operations[root];
      if (!head?.headCommit || head.head !== branch) {
        stop();
        return;
      }
      // Git can publish the commit before it removes MERGE_HEAD.
      if (operation === "merge" && !finished.has(root)) continue;
      if (operation || head.headCommit === before) {
        stop();
        return;
      }
      if (!finished.has(root)) finished.set(root, head.headCommit);
    }
    if (finished.size !== merges.length) return;
    stop();
    void verify();
  };
  const offVcs = useVcs.subscribe((next, previous) => {
    if (next.heads !== previous.heads || next.operations !== previous.operations) observe(next);
    if (
      next.status !== previous.status ||
      next.byPath !== previous.byPath ||
      next.operations !== previous.operations ||
      next.roots !== previous.roots ||
      next.statusLoaded !== previous.statusLoaded
    )
      autoFinish(next);
  });
  const offProject = useProject.subscribe(() => {
    if (!isCurrentProject()) stop();
  });
  for (const root of roots) sessions.set(root, session);
  const initial = useVcs.getState();
  observe(initial);
  autoFinish(initial);
  return active ? session : null;
}

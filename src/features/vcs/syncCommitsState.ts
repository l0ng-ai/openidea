/** Which branch's incoming and outgoing commits are listed; the popup loads when they first are. */
import type { BranchInfo } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { activeRepository } from "./activeRepository";
import { currentRepoRoot, unfetchedBranch, useVcs } from "./store";
import type { SyncBranch, SyncDirection } from "./syncCommits";
import { create } from "zustand";

export interface SyncCommitsSource {
  repo: string | null;
  branch: SyncBranch;
  /** Only the side whose marker was clicked; `undefined` lists both. */
  direction?: SyncDirection;
  unfetchedRemote?: string;
}

export const useSyncCommits = create<{ source: SyncCommitsSource | null }>(() => ({ source: null }));
let openGeneration = 0;

/** Opens the commit list of `source` (a marker click, or the branches popup entry). */
export function showSyncCommits(source: SyncCommitsSource) {
  openGeneration++;
  useSyncCommits.setState({ source });
}

export function showBranchSync(repo: string | null, info: BranchInfo, direction?: SyncDirection) {
  showSyncCommits(syncSource(repo, info, direction));
}

/** The active file's repository also scopes the Branches popup entry and Find Action. */
export async function showSyncCommitsForCurrent(direction?: SyncDirection) {
  const request = ++openGeneration;
  const { branch, branchRoot, roots } = useVcs.getState();
  const project = useProject.getState().project;
  const repo = activeRepository();
  const info =
    repo && roots.length > 1 && repo !== branchRoot
      ? await call(commands.vcsBranchInfo(repo)).catch(() => null)
      : branch;
  if (info && request === openGeneration && project === useProject.getState().project)
    showBranchSync(repo, info, direction);
}

export function syncSource(repo: string | null, info: BranchInfo, direction?: SyncDirection): SyncCommitsSource {
  const pending = unfetchedBranch(useVcs.getState().unfetched, repo ?? currentRepoRoot(), info.head, info.trackedTip);
  return {
    repo,
    branch: {
      branch: info.head,
      upstream: info.upstream,
      ahead: info.ahead,
      behind: info.behind,
      outgoing: info.outgoing,
    },
    direction,
    unfetchedRemote: pending?.trackedTip.tracking.remote,
  };
}

/**
 * The pull request of the checked-out branch (IntelliJ's `prOnCurrentBranch` with
 * `GHPRReviewBranchStateSharedViewModel`): the open pull request whose head is the remote
 * branch the current branch tracks, looked up again when the branch, its upstream or the
 * repository changes; and whether the local branch is out of sync with it (`updateRequired`:
 * its head commit is not in the local history), checked again when HEAD or the pull
 * request's head moves.
 *
 * "Update to Enable Review Mode…" reloads the details, then fetches and checks out the
 * branch (`gh pr checkout`).
 */
import { create } from "zustand";
import { useVcs, type VcsState } from "@/features/vcs/store";
import { backgroundRequestsBlocked, onBackgroundRequestsChange } from "@/platform/backgroundRequests";
import { call, commands } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { notifications } from "@/workbench/contributions";
import { errorMessage, rest } from "../api/client";
import { checkoutPullRequest } from "../data/local";
import {
  loadPullRequestData,
  pullRequestData,
  reloadPullRequestData,
  subscribePullRequestData,
} from "../data/pullRequest";
import { reviewRoot, useGhRepository } from "../data/repository";
import { isUpdateRequired, openPullRequestQuery, trackedBranch } from "./model";

export interface ReviewBranchState {
  /** The open pull request whose head the current branch tracks. */
  number: number | null;
  /** The local branch. */
  branch: string | null;
  /** The pull request's head is not in the local history. */
  updateRequired: boolean;
}

export const useReviewBranch = create<ReviewBranchState>(() => ({ number: null, branch: null, updateRequired: false }));

let lookupSeq = 0;
/** The branch and its two tracking settings as the last lookup read them. */
let lookedUp: string | null = null;

/** The review repository when the VCS store reads another repository's branch, else null. */
function otherReviewRoot(s: VcsState): string | null {
  const root = reviewRoot(s);
  return root && s.roots.length > 1 && root !== s.branchRoot ? root : null;
}

/**
 * The current branch of the review repository (`reviewRoot`): `branch` while it is the one the
 * VCS store read it for (as `useWidgetBranch` decides), else its entry in `heads`, which has no upstream.
 */
function connectedBranch(
  s: VcsState,
): { head: string | null; headCommit: string | null; upstream: string | null; trackedTip: string | null } | null {
  const root = otherReviewRoot(s);
  if (!root)
    return s.branch
      ? {
          head: s.branch.head,
          headCommit: s.branch.headCommit,
          upstream: s.branch.upstream,
          trackedTip: s.branch.trackedTip?.commit ?? null,
        }
      : null;
  const head = s.heads[root];
  return head ? { head: head.head, headCommit: head.headCommit, upstream: null, trackedTip: null } : null;
}

/** The open pull request for the current branch of the review repository, or null. */
async function findPullRequestForCurrentBranch(): Promise<{ number: number; branch: string } | null> {
  const connection = useGhRepository.getState().connection;
  const head = connectedBranch(useVcs.getState())?.head;
  if (!connection || !head || backgroundRequestsBlocked()) return null;
  const repo = reviewRoot();
  const [remote, merge, remotes] = await Promise.all([
    call(commands.vcsConfigGet(repo, `branch.${head}.remote`)),
    call(commands.vcsConfigGet(repo, `branch.${head}.merge`)),
    call(commands.vcsRemotes(repo)),
  ]);
  lookedUp = `${head}\n${remote}\n${merge}`;
  const tracked = trackedBranch(remote, merge, remotes, connection.coordinates);
  if (!tracked) return null;
  if (tracked.pullRequest !== null) return { number: tracked.pullRequest, branch: head };
  const query = openPullRequestQuery(connection.coordinates, tracked);
  if (!query) return null;
  const found = await rest<Array<{ number: number }> | null>("GET", query);
  const number = found?.[0]?.number;
  return typeof number === "number" ? { number, branch: head } : null;
}

/**
 * The VCS store reads the upstream only of its own branch root, so a change of the review
 * repository's upstream under the same HEAD shows up only in its git config: reads that, and
 * looks the pull request up again when it differs from the last lookup.
 */
async function refreshIfTrackingChanged(head: string): Promise<void> {
  const repo = reviewRoot();
  try {
    const [remote, merge] = await Promise.all([
      call(commands.vcsConfigGet(repo, `branch.${head}.remote`)),
      call(commands.vcsConfigGet(repo, `branch.${head}.merge`)),
    ]);
    const read = `${head}\n${remote}\n${merge}`;
    if (lookedUp !== read && connectedBranch(useVcs.getState())?.head === head) {
      // Recorded now, not when the lookup finishes: the next refresh must see this change as seen.
      lookedUp = read;
      void refreshCurrentBranchPullRequest();
    }
  } catch {
    // The next refresh reads it again.
  }
}

/** Looks up the pull request of the current branch again (`prOnCurrentBranch`). */
export async function refreshCurrentBranchPullRequest(): Promise<void> {
  const seq = ++lookupSeq;
  let found: { number: number; branch: string } | null = null;
  try {
    found = await findPullRequestForCurrentBranch();
  } catch (e) {
    console.warn("Could not lookup a pull request for current branch", e);
  }
  if (seq !== lookupSeq) return;
  const s = useReviewBranch.getState();
  if (found?.number === s.number && found?.branch === s.branch) return;
  useReviewBranch.setState({ number: found?.number ?? null, branch: found?.branch ?? null, updateRequired: false });
  if (found) {
    void loadPullRequestData(found.number, "details").catch(() => undefined);
    void loadPullRequestData(found.number, "changes").catch(() => undefined);
  }
  await refreshSyncState();
}

let syncSeq = 0;
/** The cached head that was already reloaded once; avoids reloading in a loop for a genuinely out-of-sync PR. */
let reloadedHead: string | null = null;

/** Checks again whether the pull request's head is in the local history. */
export async function refreshSyncState(): Promise<void> {
  const seq = ++syncSeq;
  const n = useReviewBranch.getState().number;
  if (n === null) return;
  let updateRequired = false;
  try {
    const pr = await loadPullRequestData(n, "details");
    let head = pr.headRefOid;
    let base = await call(commands.vcsMergeBase(reviewRoot(), head, "HEAD")).catch(() => null);
    if (isUpdateRequired(head, base) && reloadedHead !== head) {
      // An amend rewrites HEAD, so cached details can hold a commit no longer in local history.
      // Reload once before warning; ordinary local commits still cost no extra request.
      reloadedHead = head;
      const fresh = await reloadPullRequestData(n, "details").catch(() => null);
      if (fresh && fresh.headRefOid !== head) {
        head = fresh.headRefOid;
        base = await call(commands.vcsMergeBase(reviewRoot(), head, "HEAD")).catch(() => null);
      }
    }
    updateRequired = isUpdateRequired(head, base);
  } catch {
    // Details not loaded: nothing to compare with (IntelliJ keeps `false`).
  }
  if (seq === syncSeq && useReviewBranch.getState().number === n) useReviewBranch.setState({ updateRequired });
}

/** "Update to Enable Review Mode…": reloads the details, then fetches and checks out the branch. */
export async function updateReviewBranch(): Promise<void> {
  const n = useReviewBranch.getState().number;
  if (n === null) return;
  // The repository the sync check ran in, even if the selection changes during the reload.
  const root = reviewRoot();
  try {
    await reloadPullRequestData(n, "details");
  } catch (e) {
    notifications().notify({
      group: "vcs",
      level: "error",
      title: tx("Pull Request branch update failed"),
      body: errorMessage(e),
      key: "github-review-branch-update",
    });
    return;
  }
  if (await checkoutPullRequest(n, root)) await refreshSyncState();
}

/** Whether the changes of the pull request are loaded, loading or failed (the widget's tooltip). */
export function changesState(n: number): "loading" | "error" | "loaded" {
  const s = pullRequestData(n, "changes");
  return s.value !== undefined ? "loaded" : s.error ? "error" : "loading";
}

/** Follows the branch, the repository and the pull request's head; returns the disposer. */
export function trackCurrentBranchPullRequest(): () => void {
  let stopData: (() => void) | null = null;
  let lastHead: string | undefined;
  const followData = (n: number | null) => {
    stopData?.();
    stopData = null;
    lastHead = undefined;
    if (n === null) return;
    stopData = subscribePullRequestData(n, () => {
      const head = pullRequestData(n, "details").value?.headRefOid;
      if (head && head !== lastHead) {
        lastHead = head;
        void refreshSyncState();
      }
    });
  };
  const disposers = [
    useVcs.subscribe((s, prev) => {
      const a = connectedBranch(s);
      const b = connectedBranch(prev);
      if (a?.head !== b?.head || a?.upstream !== b?.upstream) void refreshCurrentBranchPullRequest();
      else {
        if (a?.headCommit !== b?.headCommit || a?.trackedTip !== b?.trackedTip) void refreshSyncState();
        if (a?.head && otherReviewRoot(s) && s.heads !== prev.heads) void refreshIfTrackingChanged(a.head);
      }
    }),
    useGhRepository.subscribe((s, prev) => {
      if (s.connection !== prev.connection) {
        reloadedHead = null;
        void refreshCurrentBranchPullRequest();
      }
    }),
    onBackgroundRequestsChange(() => void refreshCurrentBranchPullRequest()),
    useReviewBranch.subscribe((s, prev) => {
      if (s.number !== prev.number) {
        reloadedHead = null;
        followData(s.number);
      }
    }),
    () => followData(null),
  ];
  void refreshCurrentBranchPullRequest();
  return () => {
    lookupSeq++;
    syncSeq++;
    disposers.reverse().forEach((d) => d());
    useReviewBranch.setState({ number: null, branch: null, updateRequired: false });
  };
}

import { samePath } from "@/platform/project";

/** Quiet time after the last repository change before the list is read again. */
export const BRANCH_PR_QUIET_MS = 2_000;
/**
 * A repository that keeps changing is still read this often: a busy agent writes to `.git`
 * more often than the quiet time, which alone would postpone the read until the turn ends.
 */
export const BRANCH_PR_MAX_WAIT_MS = 10_000;

export function branchPrRefresh(load: () => Promise<void>) {
  let running = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** When the first change that no read has covered yet arrived. */
  let changedAt: number | null = null;

  const run = () => {
    clearTimeout(timer);
    changedAt = null;
    running = true;
    const done = () => {
      running = false;
      if (!disposed && changedAt !== null) arm(changedAt);
    };
    void load().then(done, done);
  };

  const arm = (since: number) => {
    clearTimeout(timer);
    const left = since + BRANCH_PR_MAX_WAIT_MS - Date.now();
    timer = setTimeout(run, Math.max(0, Math.min(BRANCH_PR_QUIET_MS, left)));
  };

  return {
    /** Reads at once (first load). */
    now() {
      if (!disposed && !running) run();
    },
    /** Reads once the repository has been quiet; joins a pending or running read. */
    schedule() {
      if (disposed) return;
      changedAt ??= Date.now();
      if (!running) arm(changedAt);
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
    },
  };
}

const trimSlash = (path: string) => path.replace(/[\\/]+$/, "");
const samePlace = (a: string, b: string) => samePath(trimSlash(a), trimSlash(b));

/** Whether a change in the repository at `changed` can concern the one at `repo`. */
export function concernsRepo(
  changed: string,
  repo: string | null,
  known: readonly string[] | null,
  windowRoot: string | null,
): boolean {
  // Skip only a change known to be elsewhere: without a repo the backend picks the primary
  // one, and it reports the window root when it cannot tell whose path changed.
  if (repo === null || samePlace(changed, repo)) return true;
  if (windowRoot !== null && samePlace(changed, windowRoot)) return true;
  return !known?.some((root) => samePlace(root, changed));
}

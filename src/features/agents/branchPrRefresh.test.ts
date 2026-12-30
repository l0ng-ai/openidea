import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BRANCH_PR_MAX_WAIT_MS, BRANCH_PR_QUIET_MS, branchPrRefresh, concernsRepo } from "./branchPrRefresh";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** A `load` whose reads stay open until the test settles them. */
function heldLoad() {
  const reads: { resolve(): void; reject(): void }[] = [];
  const load = vi.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        reads.push({ resolve, reject });
      }),
  );
  return { load, reads };
}

describe("branchPrRefresh", () => {
  it("reads after the quiet time", async () => {
    const load = vi.fn(async () => {});
    const refresh = branchPrRefresh(load);
    refresh.schedule();
    await advance(BRANCH_PR_QUIET_MS - 1);
    expect(load).not.toHaveBeenCalled();
    await advance(1);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("reads within the maximum wait while changes keep coming", async () => {
    const load = vi.fn(async () => {});
    const refresh = branchPrRefresh(load);
    const change = setInterval(refresh.schedule, 900);
    refresh.schedule();
    await advance(BRANCH_PR_MAX_WAIT_MS - 1);
    expect(load).not.toHaveBeenCalled();
    await advance(1);
    expect(load).toHaveBeenCalledTimes(1);
    clearInterval(change);
  });

  it.each(["resolve", "reject"] as const)("reads once more after changes during a read that %ss", async (end) => {
    const { load, reads } = heldLoad();
    const refresh = branchPrRefresh(load);
    refresh.now();
    refresh.schedule();
    refresh.schedule();
    await advance(BRANCH_PR_MAX_WAIT_MS * 2);
    expect(load).toHaveBeenCalledTimes(1);
    reads[0]![end]();
    await advance(BRANCH_PR_QUIET_MS);
    expect(load).toHaveBeenCalledTimes(2);
    reads[1]!.resolve();
    await advance(BRANCH_PR_MAX_WAIT_MS);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("drops a pending read on dispose", async () => {
    const load = vi.fn(async () => {});
    const refresh = branchPrRefresh(load);
    refresh.schedule();
    refresh.dispose();
    expect(vi.getTimerCount()).toBe(0);
    refresh.now();
    refresh.schedule();
    await advance(BRANCH_PR_MAX_WAIT_MS);
    expect(load).not.toHaveBeenCalled();
  });

  it("does not repeat a read that finishes after dispose", async () => {
    const { load, reads } = heldLoad();
    const refresh = branchPrRefresh(load);
    refresh.now();
    refresh.schedule();
    refresh.dispose();
    reads[0]!.resolve();
    await advance(BRANCH_PR_MAX_WAIT_MS);
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("concernsRepo", () => {
  const known = ["/work/repos/a", "/work/repos/b"];

  it.each([
    ["its own repository", "/work/repos/a", "/work/repos/a", true],
    ["its own repository with a trailing slash", "/work/repos/a/", "/work/repos/a", true],
    ["another known repository", "/work/repos/b", "/work/repos/a", false],
    ["another known repository with a trailing slash", "/work/repos/b/", "/work/repos/a", false],
    ["an unknown path", "/work/elsewhere", "/work/repos/a", true],
    ["the window root", "/work/repos/", "/work/repos/a", true],
    ["any path when the repository is unknown", "/work/repos/b", null, true],
  ])("%s", (_name, changed, repo, expected) => {
    expect(concernsRepo(changed, repo, known, "/work/repos")).toBe(expected);
  });

  it("accepts any path when the roots are unknown", () => {
    expect(concernsRepo("/work/repos/b", "/work/repos/a", null, "/work/repos")).toBe(true);
  });
});

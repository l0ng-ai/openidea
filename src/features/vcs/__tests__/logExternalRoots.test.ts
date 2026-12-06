import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Commit, LogQuery } from "@/bindings";

const api = vi.hoisted(() => ({
  log: vi.fn(),
  refs: vi.fn(),
  cancel: vi.fn(),
  roots: vi.fn(),
  branchInfo: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsLog: (repo: string | null, query: LogQuery) => api.log(repo, query),
      vcsLogRefs: () => api.refs(),
      cancelRequest: (id: number) => api.cancel(id),
      vcsRoots: () => api.roots(),
      vcsStatus: () => Promise.resolve({ status: "ok", data: [] }),
      vcsBranches: () => Promise.resolve({ status: "ok", data: [] }),
      vcsStashes: () => Promise.resolve({ status: "ok", data: [] }),
      vcsBranchInfo: (repo: string | null) => api.branchInfo(repo),
      vcsConfigGet: () => Promise.resolve({ status: "ok", data: null }),
      vcsOpenExternalLog: (repo: string) => Promise.resolve({ status: "ok", data: repo }),
    },
  };
});

import { useVcs } from "../store";
import { emptyFilters, openLogTab, reloadLog, selectGitTab, useGitLog } from "../logStore";
import { registerVcsActions } from "../actions";
import { executeAction } from "@/platform/actions";

const ok = <T>(data: T) => ({ status: "ok" as const, data });
const c = (id: string): Commit => ({
  id,
  shortId: id,
  parents: [],
  refs: [],
  author: "A",
  email: "a@example.com",
  timeMs: 0,
  summary: id,
  message: id,
});

beforeEach(() => {
  api.log.mockReset().mockResolvedValue(ok([c("p1"), c("w1")]));
  api.refs.mockReset().mockResolvedValue(ok({}));
  api.cancel.mockReset().mockResolvedValue(undefined);
  api.roots.mockReset().mockResolvedValue(
    ok([
      {
        root: "/repo",
        branchRoot: "/repo",
        kind: "git",
        operation: null,
        head: "main",
        headCommit: "c1",
        external: false,
      },
      {
        root: "/wt",
        branchRoot: "/wt",
        kind: "git",
        operation: null,
        head: "feat",
        headCommit: "c2",
        external: true,
      },
    ]),
  );
  useVcs.setState({
    root: "/repo",
    repo: "/repo",
    roots: ["/repo", "/wt"],
    externalRoots: new Set(["/wt"]),
    branches: [],
  });
  useGitLog.setState({
    shownLog: "log",
    tab: "log",
    logTabs: [],
    filters: emptyFilters(),
    commits: [],
    selection: [],
    selected: null,
    seek: null,
    done: false,
    fragments: { expanded: new Set(), collapsed: new Set(), merges: new Set() },
    cherryHighlight: null,
    generation: useGitLog.getState().generation + 1,
  });
});
describe("External repositories in the log", () => {
  it("keeps external roots out of the main log's default repositories", async () => {
    await reloadLog();
    const repos = new Set(api.log.mock.calls.map(([repo]) => repo));
    expect(repos.has("/repo")).toBe(true);
    expect(repos.has("/wt")).toBe(false);
  });

  it("keeps an external root in a tab that names it", async () => {
    const id = openLogTab("external", "/wt");
    selectGitTab(id);
    await reloadLog(undefined, id);
    const repos = new Set(api.log.mock.calls.map(([repo]) => repo));
    expect(repos.has("/wt")).toBe(true);
    expect(repos.has("/repo")).toBe(false);
  });
});

describe("vcs.followExternalRoot / vcs.unfollowExternalRoot", () => {
  let dispose: (() => void) | undefined;

  beforeEach(() => {
    api.log.mockResolvedValue(ok([]));
    api.refs.mockResolvedValue(ok({}));
    api.branchInfo.mockResolvedValue(
      ok({
        head: "main",
        headCommit: "c1",
        upstream: null,
        ahead: 0,
        behind: 0,
        operation: null,
      }),
    );
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
  });

  it("saves the pre-follow repo once and restores it only on the last unfollow", async () => {
    useVcs.setState({
      repo: "/repo",
      roots: ["/repo", "/wt"],
      branches: [],
      available: true,
    });
    const off = registerVcsActions();
    dispose = off;
    await executeAction("vcs.followExternalRoot", "/wt");
    await executeAction("vcs.unfollowExternalRoot", "/wt");
    expect(useVcs.getState().repo).toBe("/repo");
  });

  it("re-asserts the followed repo after a mid-follow reset", async () => {
    useVcs.setState({
      repo: "/repo",
      roots: ["/repo", "/wt"],
      branches: [],
      available: true,
    });
    const off = registerVcsActions();
    dispose = off;
    const info = ok({
      head: "main",
      headCommit: "c1",
      upstream: null,
      ahead: 0,
      behind: 0,
      operation: null,
    });
    // One refresh answers for the worktree's branch info with a reset: the selection fell
    // back to the first root while the follow was still running.
    let resetOnce = false;
    api.branchInfo.mockImplementation(async (repo: string | null) => {
      if (repo === "/wt" && !resetOnce) {
        resetOnce = true;
        useVcs.setState({ repo: "/repo" });
      }
      return info;
    });
    await executeAction("vcs.followExternalRoot", "/wt");
    // The re-assert subscription put the followed worktree back, exactly once.
    await vi.waitFor(() => expect(useVcs.getState().repo).toBe("/wt"));
    expect(api.branchInfo).toHaveBeenCalledWith("/wt");
  });

  it("keeps the saved repo when a mid-chain unfollow passes restore: false", async () => {
    useVcs.setState({
      repo: "/repo",
      roots: ["/repo", "/wt"],
      branches: [],
      available: true,
    });
    const off = registerVcsActions();
    dispose = off;
    await executeAction("vcs.followExternalRoot", "/wt");
    await executeAction("vcs.unfollowExternalRoot", {
      root: "/wt",
      restore: false,
    });
    expect(useVcs.getState().repo).toBe("/wt");
  });
});

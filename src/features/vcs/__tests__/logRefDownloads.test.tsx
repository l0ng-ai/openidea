import type { Branch, BranchInfo, Commit, LogQuery, VcsRoot } from "@/bindings";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "@/test/deferred";

type Ok<T> = { status: "ok"; data: T };
const ok = <T,>(data: T): Ok<T> => ({ status: "ok", data });

const api = vi.hoisted(() => ({
  roots: vi.fn<() => Promise<Ok<VcsRoot[]>>>(),
  status: vi.fn(),
  branchInfo: vi.fn<() => Promise<Ok<BranchInfo>>>(),
  branches: vi.fn<(repo: string | null) => Promise<Ok<Branch[]>>>(),
  logRefs: vi.fn<(repo: string | null) => Promise<Ok<Record<string, string>>>>(),
  commitRefs: vi.fn<(repo: string | null, ids: string[]) => Promise<Ok<Record<string, string[]>>>>(),
  refsVersion: vi.fn<(repo: string | null) => Promise<Ok<number | null>>>(),
  tags: vi.fn<(repo: string | null) => Promise<Ok<string[]>>>(),
  log: vi.fn<(repo: string | null, query: LogQuery) => Promise<Ok<Commit[]>>>(),
}));

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      vcsRoots: () => api.roots(),
      vcsStatus: () => api.status(),
      vcsStatusPaths: () => api.status(),
      vcsBranchInfo: () => api.branchInfo(),
      vcsBranches: (repo: string | null) => api.branches(repo),
      vcsLogRefs: (repo: string | null) => api.logRefs(repo),
      vcsCommitRefs: (repo: string | null, ids: string[]) => api.commitRefs(repo, ids),
      vcsRefsVersion: (repo: string | null) => api.refsVersion(repo),
      vcsTags: (repo: string | null) => api.tags(repo),
      vcsLog: (repo: string | null, query: LogQuery) => api.log(repo, query),
      vcsOpenExternalLog: (repo: string) => Promise.resolve(ok(repo)),
      cancelRequest: () => Promise.resolve(ok(null)),
      vcsStashes: () => Promise.resolve(ok([])),
      vcsConfigGet: () => Promise.resolve(ok(null)),
      vcsLogDetails: () => Promise.resolve(ok({ message: "", containingBranches: [] })),
      vcsLogDetailsBatch: () => Promise.resolve(ok([])),
      vcsInvalidateLogSignatures: () => Promise.resolve(ok(null)),
    },
  };
});

import { LogView } from "../GitLog";
import { DEFAULT_LOG_OPTIONS, useLogOptions } from "../logOptions";
import { emptyFilters, initLogBranchFilter, reloadLog, useGitLog } from "../logStore";
import { loadBranches, refreshNow, refreshPathsNow, useVcs } from "../store";

const b = (name: string, opts: Partial<Branch> = {}): Branch => ({
  name,
  remote: false,
  current: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  lastCommitMs: 0,
  commit: "c1",
  ...opts,
});

const commit = (id: string, parents: string[] = [], refs: string[] = []): Commit => ({
  id,
  shortId: id.slice(0, 7),
  parents,
  refs,
  author: "Dev",
  email: "dev@example.com",
  timeMs: 1000,
  summary: id,
  message: id,
});

const REPO = "/repo";
const baseBranches = [b("main", { current: true, commit: "c1" }), b("origin/main", { remote: true, commit: "c1" })];
const baseBranchInfo: BranchInfo = {
  head: "main",
  headCommit: "c1",
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  operation: null,
};

function makeRoot(overrides: Record<string, unknown> = {}): VcsRoot {
  return {
    root: REPO,
    branchRoot: REPO,
    kind: "git",
    head: "main",
    headCommit: "c1",
    operation: null,
    shallow: false,
    ...overrides,
  } as VcsRoot;
}

beforeEach(() => {
  localStorage.clear();
  api.roots.mockReset().mockResolvedValue(ok([makeRoot({ refsVersion: 1, hasTags: true })]));
  api.status.mockReset().mockResolvedValue(ok([]));
  api.branchInfo.mockReset().mockResolvedValue(ok(baseBranchInfo));
  api.branches.mockReset().mockResolvedValue(ok(baseBranches));
  api.logRefs.mockReset().mockResolvedValue(ok({ HEAD: "c1", main: "c1", "origin/main": "c1", "tag: v1": "c1" }));
  api.commitRefs.mockReset().mockResolvedValue(ok({ c1: ["tag: v1"] }));
  api.refsVersion.mockReset().mockResolvedValue(ok(1));
  api.tags.mockReset().mockResolvedValue(ok(["v1", "v2"]));
  api.log.mockReset().mockResolvedValue(ok([commit("c1", [], ["HEAD", "main"])]));

  useVcs.setState(useVcs.getInitialState(), true);
  useVcs.setState({
    available: true,
    root: REPO,
    repo: REPO,
    roots: [REPO],
    kinds: { [REPO]: "git" },
    branchRoots: { [REPO]: REPO },
    heads: { [REPO]: { head: "main", headCommit: "c1", shallow: false } },
    branch: baseBranchInfo,
    statusLoaded: true,
  });
  useGitLog.setState({
    shownLog: "log",
    tab: "log",
    logTabs: [],
    commits: [],
    loading: false,
    error: null,
    filters: { ...emptyFilters(), branches: ["main"] },
    selection: [],
    selected: null,
    done: false,
    branchScope: REPO,
    generation: useGitLog.getState().generation + 1,
  });
  useLogOptions.setState({ ...DEFAULT_LOG_OPTIONS, showBranches: true, showDetails: false });
});

afterEach(async () => {
  api.branches.mockResolvedValue(ok(baseBranches));
  api.log.mockResolvedValue(ok([]));
  await reloadLog();
  vi.restoreAllMocks();
});

describe("Git Log ref download avoidance (#10959)", () => {
  it("starts loading the first log page without waiting for vcsBranches", async () => {
    const gate = deferred<Ok<Branch[]>>();
    api.branches.mockReturnValue(gate.promise);

    await refreshNow();
    api.log.mockClear();
    api.branches.mockClear();

    render(<LogView />);
    try {
      await waitFor(() => expect(api.log).toHaveBeenCalled());
      // Log commits arrived before vcsBranches even settled.
      await waitFor(() => expect(useGitLog.getState().commits.map((c) => c.id)).toEqual(["c1"]));
    } finally {
      gate.resolve(ok(baseBranches));
      await act(async () => {
        await Promise.resolve();
      });
    }
  });

  it("does not re-download branches, log refs, or tags on unchanged Git refreshes or file edits", async () => {
    await refreshNow();
    render(<LogView />);
    await waitFor(() => expect(useGitLog.getState().commits).toHaveLength(1));
    await waitFor(() => expect(api.branches).toHaveBeenCalled());
    // Flush any initial microtasks.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // Opening the log should download branches at most once, never vcsLogRefs, and not tags while Tags is collapsed.
    expect(api.branches).toHaveBeenCalledTimes(1);
    expect(api.logRefs).not.toHaveBeenCalled();
    expect(api.tags).not.toHaveBeenCalled();
    expect(screen.getByText("Tags")).toBeInTheDocument();

    api.branches.mockClear();
    api.logRefs.mockClear();
    api.tags.mockClear();
    api.log.mockClear();

    // Multiple Git refreshes with unchanged refsVersion must download zero branch/ref/tag lists.
    for (let i = 0; i < 5; i++) {
      // oxlint-disable-next-line no-await-in-loop -- refreshes arrive sequentially
      await act(async () => {
        await refreshNow();
      });
    }
    // File-change status refreshes (version++) must also not trigger branch downloads.
    await act(async () => {
      await refreshPathsNow(["/repo/src/a.ts"]);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(api.branches).not.toHaveBeenCalled();
    expect(api.logRefs).not.toHaveBeenCalled();
    expect(api.tags).not.toHaveBeenCalled();
    expect(api.log).not.toHaveBeenCalled();

    // Expanding Tags loads tags on demand, once.
    fireEvent.mouseDown(screen.getByText("Tags"));
    fireEvent.keyDown(screen.getByRole("tree", { name: "Branches" }), { key: "ArrowRight" });
    expect(await screen.findByText("v1")).toBeInTheDocument();
    expect(api.tags).toHaveBeenCalledTimes(1);
  });

  it("refreshes only when refsVersion advances and avoids vcsLogRefs on linear branch reload", async () => {
    await refreshNow();
    render(<LogView />);
    await waitFor(() => expect(useGitLog.getState().commits).toHaveLength(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    api.branches.mockClear();
    api.logRefs.mockClear();
    api.tags.mockClear();
    api.log.mockClear();

    // Simulate a new commit on main: refsVersion advances 1 -> 2.
    const nextBranchInfo: BranchInfo = { ...baseBranchInfo, headCommit: "c2" };
    const nextBranches = [b("main", { current: true, commit: "c2" }), b("origin/main", { remote: true, commit: "c1" })];
    api.roots.mockResolvedValue(ok([makeRoot({ refsVersion: 2, headCommit: "c2", hasTags: true })]));
    api.branchInfo.mockResolvedValue(ok(nextBranchInfo));
    api.branches.mockResolvedValue(ok(nextBranches));
    api.log.mockResolvedValue(ok([commit("c2", ["c1"], ["HEAD", "main"]), commit("c1", [], [])]));

    await act(async () => {
      await refreshNow();
    });
    await waitFor(() => expect(useGitLog.getState().commits.map((c) => c.id)).toEqual(["c2", "c1"]));
    expect(api.branches).toHaveBeenCalledTimes(1);
    expect(api.commitRefs).toHaveBeenCalledWith(REPO, ["c1"]);
    expect(api.logRefs).not.toHaveBeenCalled();
    expect(api.tags).not.toHaveBeenCalled();
  });

  it("re-downloads only the changed repository's branches in a multi-repo workspace", async () => {
    const repoA = "/ws/a";
    const repoB = "/ws/b";
    const branchesA = [b("main", { current: true, commit: "a1" })];
    const branchesB = [b("main", { current: true, commit: "b1" })];
    api.roots.mockResolvedValue(
      ok([
        makeRoot({ root: repoA, branchRoot: repoA, headCommit: "a1", refsVersion: 1, hasTags: false }),
        makeRoot({ root: repoB, branchRoot: repoB, headCommit: "b1", refsVersion: 10, hasTags: false }),
      ]),
    );
    api.branches.mockImplementation(async (repo) => ok(repo === repoB ? branchesB : branchesA));
    api.log.mockImplementation(async (repo) => ok([commit(repo === repoB ? "b1" : "a1", [], ["HEAD", "main"])]));

    useVcs.setState({
      available: true,
      root: "/ws",
      repo: repoA,
      roots: [repoA, repoB],
      kinds: { [repoA]: "git", [repoB]: "git" },
      branchRoots: { [repoA]: repoA, [repoB]: repoB },
      heads: {
        [repoA]: { head: "main", headCommit: "a1", shallow: false },
        [repoB]: { head: "main", headCommit: "b1", shallow: false },
      },
      branch: { ...baseBranchInfo, headCommit: "a1" },
      statusLoaded: true,
    });
    useGitLog.setState({ filters: emptyFilters(), branchScope: null });

    await refreshNow();
    render(<LogView />);
    await waitFor(() => expect(useGitLog.getState().commits).toHaveLength(2));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    // Neither repository has tags, so vcsTags must never be called.
    expect(api.tags).not.toHaveBeenCalled();

    api.branches.mockClear();
    api.logRefs.mockClear();
    api.tags.mockClear();

    // Only repoA advances refsVersion (1 -> 2); repoB stays at 10.
    api.roots.mockResolvedValue(
      ok([
        makeRoot({ root: repoA, branchRoot: repoA, headCommit: "a2", refsVersion: 2, hasTags: false }),
        makeRoot({ root: repoB, branchRoot: repoB, headCommit: "b1", refsVersion: 10, hasTags: false }),
      ]),
    );
    api.branches.mockImplementation(async (repo) =>
      ok(repo === repoB ? branchesB : [b("main", { current: true, commit: "a2" })]),
    );

    await act(async () => {
      await refreshNow();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(api.branches.mock.calls.map(([r]) => r)).toEqual([repoA]);
    expect(api.logRefs).not.toHaveBeenCalled();
    expect(api.tags).not.toHaveBeenCalled();
  });

  it("opens the Branch filter popup from cached branches without extra vcsBranches calls", async () => {
    await refreshNow();
    render(<LogView />);
    await waitFor(() => expect(useGitLog.getState().commits).toHaveLength(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    api.branches.mockClear();

    fireEvent.click(screen.getByRole("button", { name: /^Branch/ }));
    expect(await screen.findByText("origin/main")).toBeInTheDocument();
    expect(api.branches).not.toHaveBeenCalled();
  });

  it("falls back cleanly to vcsLogRefs and caches unsupported vcsCommitRefs on older openidea-server", async () => {
    await refreshNow();
    render(<LogView />);
    await waitFor(() => expect(useGitLog.getState().commits).toHaveLength(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    api.logRefs.mockClear();
    api.commitRefs.mockClear();
    api.commitRefs.mockRejectedValue(new Error("command vcs_commit_refs is not available remotely"));
    api.roots.mockResolvedValue(ok([makeRoot({ refsVersion: 2, headCommit: "c2", hasTags: true })]));
    api.branchInfo.mockResolvedValue(ok({ ...baseBranchInfo, headCommit: "c2" }));
    api.branches.mockResolvedValue(
      ok([b("main", { current: true, commit: "c2" }), b("origin/main", { remote: true, commit: "c1" })]),
    );
    api.log.mockResolvedValue(ok([commit("c2", ["c1"], ["HEAD", "main"]), commit("c1", [], [])]));

    await act(async () => {
      await refreshNow();
    });
    await waitFor(() => expect(useGitLog.getState().commits.map((c) => c.id)).toEqual(["c2", "c1"]));
    expect(api.commitRefs).toHaveBeenCalledTimes(1);
    expect(api.logRefs).toHaveBeenCalledWith(REPO);

    // Second linear reload must not probe vcsCommitRefs again once the server reported it unavailable.
    api.commitRefs.mockClear();
    api.logRefs.mockClear();
    api.roots.mockResolvedValue(ok([makeRoot({ refsVersion: 3, headCommit: "c3", hasTags: true })]));
    api.branchInfo.mockResolvedValue(ok({ ...baseBranchInfo, headCommit: "c3" }));
    api.branches.mockResolvedValue(
      ok([b("main", { current: true, commit: "c3" }), b("origin/main", { remote: true, commit: "c1" })]),
    );
    api.log.mockResolvedValue(ok([commit("c3", ["c2"], ["HEAD", "main"]), commit("c2", ["c1"], [])]));
    await act(async () => {
      await refreshNow();
    });
    await waitFor(() => expect(useGitLog.getState().commits.map((c) => c.id)).toEqual(["c3", "c2", "c1"]));
    expect(api.commitRefs).not.toHaveBeenCalled();
    expect(api.logRefs).toHaveBeenCalledWith(REPO);
  });

  it("polls vcsRefsVersion instead of vcsLogRefs in external read-only logs", async () => {
    vi.useFakeTimers();
    try {
      useVcs.setState({ root: null, repo: null, roots: [], available: false });
      useGitLog.setState({
        shownLog: "ext:1",
        tab: "ext:1",
        logTabs: [{ id: "ext:1", kind: "external", target: "/ext", repo: "/ext", readOnly: true }],
        filters: emptyFilters(),
        commits: [],
      });
      api.refsVersion.mockResolvedValue(ok(7));
      api.log.mockResolvedValue(ok([commit("e1", [], ["HEAD", "main"])]));

      render(<LogView />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      // Mount itself must never call vcsLogRefs; baseline uses vcsRefsVersion.
      expect(api.logRefs).not.toHaveBeenCalled();
      expect(api.refsVersion).toHaveBeenCalledTimes(1);
      api.refsVersion.mockClear();
      api.log.mockClear();

      // Project refsVersion bumps must not trigger external log vcsLogRefs or reloads.
      act(() => useVcs.setState((s) => ({ refsVersion: s.refsVersion + 1 })));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(api.logRefs).not.toHaveBeenCalled();
      expect(api.log).not.toHaveBeenCalled();

      // Three 5s ticks with unchanged refsVersion: zero vcsLogRefs and zero log reloads.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(api.refsVersion).toHaveBeenCalledTimes(3);
      expect(api.logRefs).not.toHaveBeenCalled();
      expect(api.log).not.toHaveBeenCalled();

      // Next tick sees refsVersion 7 -> 8 and reloads once without calling vcsLogRefs.
      api.refsVersion.mockResolvedValue(ok(8));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(api.logRefs).not.toHaveBeenCalled();
      expect(api.log).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hydrates fresh refBranches and remoteNames after vcsLog beats a slower vcsBranches reload", async () => {
    await refreshNow();
    render(<LogView />);
    await waitFor(() => expect(useGitLog.getState().commits).toHaveLength(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // Advance refsVersion while vcsBranches is slower than vcsLog.
    const gate = deferred<Ok<Branch[]>>();
    api.branches.mockReturnValue(gate.promise);
    api.roots.mockResolvedValue(ok([makeRoot({ refsVersion: 2, headCommit: "c1", hasTags: true })]));
    api.log.mockResolvedValue(ok([commit("c1", [], ["HEAD", "main", "feature", "origin/feature"])]));
    api.commitRefs.mockResolvedValue(ok({ c1: ["HEAD", "main", "feature", "origin/feature"] }));

    const refreshing = act(async () => {
      await refreshNow();
    });
    // Wait until vcsLog delivered updated refs before branches resolve.
    await waitFor(() => expect(useGitLog.getState().commits[0]?.refs).toContain("origin/feature"));
    // refBranches must not be baked with stale pre-change branches.
    expect(useGitLog.getState().commits[0]?.refBranches).toBeUndefined();

    const updatedBranches = [
      ...baseBranches,
      b("feature", { commit: "c1" }),
      b("origin/feature", { remote: true, commit: "c1" }),
    ];
    gate.resolve(ok(updatedBranches));
    await refreshing;

    await waitFor(() =>
      expect(useGitLog.getState().commits[0]?.refBranches?.map((br) => br.name)).toEqual([
        "main",
        "feature",
        "origin/feature",
      ]),
    );
    expect(useGitLog.getState().commits[0]?.remoteNames).toContain("origin/feature");
  });

  it("does not reuse stale onCurrentBranch or double-shift logPosition on checkout or post-seek reload", async () => {
    // 1) Viewing `main` while HEAD is on `feature`, then checking out `main`: must do a full reload (stopAt: null).
    useVcs.setState({
      heads: { [REPO]: { head: "feature", headCommit: "f1", shallow: false } },
      branch: { ...baseBranchInfo, head: "feature", headCommit: "f1" },
    });
    api.log.mockResolvedValue(ok([{ ...commit("c1", [], ["main"]), onCurrentBranch: false }]));
    await reloadLog();
    expect(useGitLog.getState().commits[0]?.onCurrentBranch).toBe(false);

    useVcs.setState({
      heads: { [REPO]: { head: "main", headCommit: "c1", shallow: false } },
      branch: { ...baseBranchInfo, head: "main", headCommit: "c1" },
    });
    api.log.mockClear();
    api.log.mockResolvedValue(ok([{ ...commit("c1", [], ["HEAD", "main"]), onCurrentBranch: true }]));
    await reloadLog({ preserve: true });
    expect(api.log.mock.lastCall?.[1].stopAt).toBeNull();
    expect(useGitLog.getState().commits[0]?.onCurrentBranch).toBe(true);

    // 2) After a seek left commits starting at logPosition > 0, reload must not use stopAt or double-shift logPosition.
    useGitLog.setState({
      commits: [{ ...commit("c500", ["c501"], []), repo: REPO, logPosition: 500, logTotal: 1000 }],
      seek: null,
    });
    api.log.mockClear();
    api.log.mockResolvedValue(ok([{ ...commit("c0", ["c1"], ["HEAD", "main"]), logPosition: 0, logTotal: 1000 }]));
    await reloadLog({ preserve: true });
    expect(api.log.mock.lastCall?.[1].stopAt).toBeNull();
    expect(useGitLog.getState().commits[0]?.logPosition).toBe(0);
  });

  it("disambiguates a local branch with fullRef while Tags is collapsed on a tagged repository", async () => {
    await refreshNow();
    render(<LogView />);
    await waitFor(() => expect(useGitLog.getState().commits).toHaveLength(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    api.log.mockClear();

    // Double-clicking local branch `main` while Tags is collapsed keeps clean label `main`
    // in filters.branches, while sending unambiguous `refs/heads/main` to vcsLog.
    const branchesTree = screen.getByRole("tree", { name: "Branches" });
    fireEvent.doubleClick(within(branchesTree).getAllByText("main")[0]!);
    await waitFor(() => expect(api.log).toHaveBeenCalled());
    expect(useGitLog.getState().filters.branches).toEqual(["main"]);
    expect(api.log.mock.lastCall?.[1].branches).toEqual(["refs/heads/main"]);
  });

  it("does not re-fetch vcsBranches from ContainingBranches when Commit Details is open on unchanged refreshes", async () => {
    const repoA = "/ws/a";
    const repoB = "/ws/b";
    api.roots.mockResolvedValue(
      ok([
        makeRoot({ root: repoA, branchRoot: repoA, headCommit: "a1", refsVersion: 1, hasTags: false }),
        makeRoot({ root: repoB, branchRoot: repoB, headCommit: "b1", refsVersion: 10, hasTags: false }),
      ]),
    );
    api.branches.mockResolvedValue(ok(baseBranches));
    api.log.mockImplementation(async (repo) => ok([commit(repo === repoB ? "b1" : "a1", [], ["HEAD", "main"])]));

    useVcs.setState({
      available: true,
      root: "/ws",
      repo: repoA,
      roots: [repoA, repoB],
      kinds: { [repoA]: "git", [repoB]: "git" },
      branchRoots: { [repoA]: repoA, [repoB]: repoB },
      heads: {
        [repoA]: { head: "main", headCommit: "a1", shallow: false },
        [repoB]: { head: "main", headCommit: "b1", shallow: false },
      },
      branch: { ...baseBranchInfo, headCommit: "a1" },
      statusLoaded: true,
    });
    useGitLog.setState({
      filters: emptyFilters(),
      selected: `${repoB}\0b1`,
      selection: [`${repoB}\0b1`],
      branchScope: null,
    });
    useLogOptions.setState({ ...DEFAULT_LOG_OPTIONS, showBranches: true, showDetails: true });

    await refreshNow();
    render(<LogView />);
    await waitFor(() => expect(useGitLog.getState().commits).toHaveLength(2));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    api.branches.mockClear();
    // Unchanged Git refresh + file edit must not cause ContainingBranches to re-fetch repoB's branches.
    await act(async () => {
      await refreshNow();
      await refreshPathsNow(["/ws/a/src/a.ts"]);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(api.branches).not.toHaveBeenCalled();
  });

  it("does not fall back to vcsLogRefs for a Git repo alongside a Subversion root", async () => {
    const gitRepo = "/ws/git";
    const svnRepo = "/ws/svn";
    api.roots.mockResolvedValue(
      ok([
        makeRoot({ root: gitRepo, branchRoot: gitRepo, kind: "git", refsVersion: 1, hasTags: false }),
        makeRoot({ root: svnRepo, branchRoot: svnRepo, kind: "subversion", head: "trunk", headCommit: null }),
      ]),
    );
    api.branches.mockImplementation(async (repo) =>
      ok(repo === svnRepo ? [b("trunk", { current: true })] : baseBranches),
    );
    api.log.mockResolvedValue(ok([commit("c1", [], ["HEAD", "main"])]));

    useVcs.setState({
      available: true,
      root: "/ws",
      repo: gitRepo,
      roots: [gitRepo, svnRepo],
      kinds: { [gitRepo]: "git", [svnRepo]: "subversion" },
      branchRoots: { [gitRepo]: gitRepo, [svnRepo]: svnRepo },
      heads: {
        [gitRepo]: { head: "main", headCommit: "c1", shallow: false },
        [svnRepo]: { head: "trunk", headCommit: null, shallow: false },
      },
      branch: baseBranchInfo,
      statusLoaded: true,
    });
    useGitLog.setState({ filters: emptyFilters(), branchScope: null });

    await refreshNow();
    render(<LogView />);
    await waitFor(() => expect(useGitLog.getState().commits.length).toBeGreaterThan(0));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(api.logRefs).not.toHaveBeenCalled();
    api.branches.mockClear();
    api.logRefs.mockClear();

    await act(async () => {
      await refreshNow();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(api.logRefs).not.toHaveBeenCalled();
    expect(api.branches).not.toHaveBeenCalled();
  });

  it("does not overwrite branches loaded while refreshStatus is in flight and does not settle filter before roots load", async () => {
    // 1) Before vcsRoots has discovered roots (roots === []), initLogBranchFilter must not settle to ["HEAD"].
    useVcs.setState({ roots: [], branchesLoaded: false, branches: [] });
    useGitLog.setState({ filters: emptyFilters(), branchScope: null });
    expect(initLogBranchFilter()).toBe(false);
    expect(useGitLog.getState().filters.branches).toEqual([]);
    expect(useGitLog.getState().branchScope).toBeNull();

    // 2) If loadBranches completes while an initial refreshStatus (started with branchesLoaded: false) is in flight,
    // refreshStatus must not wipe useVcs.branches back to [].
    const rootsGate = deferred<Ok<VcsRoot[]>>();
    useVcs.setState({ roots: [REPO], repo: REPO, branches: [], branchesLoaded: false });
    api.roots.mockReturnValueOnce(rootsGate.promise);
    const refreshing = refreshNow();
    await loadBranches(false);
    expect(useVcs.getState().branches).toEqual(baseBranches);
    expect(useVcs.getState().branchesLoaded).toBe(true);

    rootsGate.resolve(ok([makeRoot({ refsVersion: 1, hasTags: false })]));
    await refreshing;
    expect(useVcs.getState().branches).toEqual(baseBranches);
  });
});

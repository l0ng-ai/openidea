import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Branch, BranchInfo, FileStatus, ProjectInfo, VcsRoot } from "@/bindings";
import { _emitEditorEvent } from "@/editor/api";
import { commands, emitLocalIdeEvent, isTauri } from "@/platform/ipc";
import { getContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import { getFileDecoration } from "@/workbench/contributions";
import {
  applyStatus,
  branchLines,
  discoverRoots,
  freezeLocalChanges,
  installVcsStore,
  loadBranches,
  loadStashes,
  onConflictsChanged,
  onConflictsCleared,
  refreshNow,
  refreshPathsNow,
  scheduleRefresh,
  selectRepo,
  useVcs,
  useVcsKind,
} from "./store";
import { renderHook } from "@testing-library/react";

vi.mock(import("@/platform/ipc"), async (original) => ({
  ...(await original()),
  isTauri: vi.fn(() => false),
}));

const git: ProjectInfo = { root: "/a", name: "a", isGit: true, trusted: true, settings: {} };
const nonGit: ProjectInfo = { root: "/b", name: "b", isGit: false, trusted: true, settings: {} };
const branch: BranchInfo = {
  head: "feature-a",
  headCommit: "abc1234",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: "merge",
};
const roots: VcsRoot[] = [
  {
    root: git.root,
    branchRoot: git.root,
    kind: "git",
    head: branch.head,
    headCommit: branch.headCommit,
    operation: "merge",
    shallow: false,
  },
];
const conflicted: FileStatus = {
  path: "/a/src/conflict.ts",
  relPath: "src/conflict.ts",
  staged: null,
  unstaged: "conflicted",
  renamedFrom: null,
};
const modified: FileStatus = {
  ...conflicted,
  path: "/a/src/edited.ts",
  relPath: "src/edited.ts",
  unstaged: "modified",
};
const status = [conflicted, modified];

type Ok<T> = { status: "ok"; data: T };
const ok = <T>(data: T): Ok<T> => ({ status: "ok", data });

let dispose: () => void;
const appeared = vi.fn();
const cleared = vi.fn();

beforeEach(() => {
  vi.spyOn(commands, "vcsRoots").mockResolvedValue(ok(roots));
  vi.spyOn(commands, "vcsStatus").mockResolvedValue(ok(status));
  vi.spyOn(commands, "vcsBranchInfo").mockResolvedValue(ok(branch));
  onConflictsChanged(appeared);
  onConflictsCleared(cleared);
  dispose = installVcsStore();
});

afterEach(() => {
  dispose();
  onConflictsChanged(() => undefined);
  onConflictsCleared(() => undefined);
  appeared.mockClear();
  cleared.mockClear();
  vi.restoreAllMocks();
  vi.mocked(isTauri).mockReset();
  useProject.setState(useProject.getInitialState(), true);
  useVcs.setState(useVcs.getInitialState(), true);
});

it("updates the notification as conflicts are resolved and reopened", () => {
  const sibling: FileStatus = { ...modified, unstaged: "conflicted" };
  applyStatus([conflicted, sibling], branch);
  applyStatus([conflicted, modified], branch);
  applyStatus([conflicted, modified], branch);
  applyStatus([conflicted, sibling], branch);
  applyStatus([modified], branch);

  expect(appeared.mock.calls).toEqual([[[conflicted, sibling]], [[conflicted]], [[conflicted, sibling]]]);
  expect(cleared).toHaveBeenCalledOnce();
});

it("keeps listing the local changes while an update shelves them, then refreshes once", async () => {
  useProject.setState({ project: git });
  await refreshNow();
  expect(useVcs.getState().status).toHaveLength(2);
  const thaw = freezeLocalChanges();
  // The update shelves the changes: git now reports none, and the watcher asks for a refresh.
  vi.mocked(commands.vcsStatus).mockResolvedValue(ok([]));
  const reads = vi.mocked(commands.vcsStatus).mock.calls.length;
  scheduleRefresh(0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(commands.vcsStatus).toHaveBeenCalledTimes(reads);
  expect(useVcs.getState().status).toHaveLength(2);
  // Restored; the held refresh runs when the update ends.
  vi.mocked(commands.vcsStatus).mockResolvedValue(ok([modified]));
  thaw();
  thaw();
  await vi.waitFor(() => expect(useVcs.getState().status).toEqual([modified]));
  expect(commands.vcsStatus).toHaveBeenCalledTimes(reads + 1);
});

const main: Branch = {
  name: "main",
  current: true,
  remote: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  lastCommitMs: null,
};
const stash = { index: 0, id: "stash", message: "wip", base: null, timeMs: 0 };

it("preserves lists first opened during a status scan and refreshes them on the next scan", async () => {
  useProject.setState({ project: git });
  await refreshNow();
  const scan = deferred<Ok<FileStatus[]>>();
  vi.mocked(commands.vcsStatus).mockReturnValueOnce(scan.promise);
  const branches = [main];
  const stashes = [stash];
  vi.spyOn(commands, "vcsBranches").mockResolvedValueOnce(ok(branches)).mockResolvedValue(ok([]));
  vi.spyOn(commands, "vcsStashes").mockResolvedValueOnce(ok(stashes)).mockResolvedValue(ok([]));
  const refresh = refreshNow();
  await Promise.all([loadBranches(false), loadStashes()]);
  scan.resolve(ok([modified]));
  await refresh;
  expect(useVcs.getState()).toMatchObject({ branches, stashes, status: [modified] });
  await refreshNow();
  expect(useVcs.getState()).toMatchObject({ branches: [], stashes: [], status });
});

it("discards lists from the previous repository when switching while branches are loading", async () => {
  const other = { ...roots[0]!, root: "/b", branchRoot: "/b", operation: null };
  vi.mocked(commands.vcsRoots).mockResolvedValue(ok([...roots, other]));
  useProject.setState({ project: git });
  await refreshNow();
  useVcs.setState({ branchesLoaded: true, stashesLoaded: true });
  const pending = deferred<Ok<Branch[]>>();
  const list = vi.spyOn(commands, "vcsBranches").mockReturnValueOnce(pending.promise);
  vi.spyOn(commands, "vcsStashes").mockResolvedValue(ok([stash]));
  const scan = refreshNow();
  await vi.waitFor(() => expect(list).toHaveBeenCalledWith(git.root));
  const switching = selectRepo(other.root);
  pending.resolve(ok([main]));
  await Promise.all([scan, switching]);
  expect(useVcs.getState()).toMatchObject({ repo: other.root, branches: [], stashes: [] });
});

it.each(["/a", "/b"])("updates cached branches opened in %s during a scan that discovers new refs", async (root) => {
  const first = { ...roots[0]!, refsVersion: 1 };
  const other = { ...first, root: "/b", branchRoot: "/b", operation: null };
  vi.mocked(commands.vcsRoots).mockResolvedValue(ok([first, other]));
  useProject.setState({ project: git });
  await refreshNow();
  const updated = [main, { ...main, name: "release", current: false }];
  vi.spyOn(commands, "vcsBranches")
    .mockResolvedValueOnce(ok([main]))
    .mockResolvedValue(ok(updated));
  await branchLines(root);
  vi.mocked(commands.vcsRoots).mockResolvedValue(ok([first, other].map((r) => ({ ...r, refsVersion: 2 }))));
  const scan = deferred<Ok<FileStatus[]>>();
  const followUp = deferred<Ok<FileStatus[]>>();
  vi.mocked(commands.vcsStatus).mockReturnValueOnce(scan.promise).mockReturnValueOnce(followUp.promise);
  const refresh = refreshNow();
  const selection = selectRepo(root);
  await loadBranches(false);
  expect(useVcs.getState().branches).toEqual([main]);
  scan.resolve(ok(status));
  await refresh;
  // The log can warm the new cache before a queued refresh finishes.
  await branchLines(root);
  followUp.resolve(ok(status));
  await selection;
  expect(useVcs.getState().branches).toEqual(updated);
});

it("clears the previous lists when a new merge selects another repository", async () => {
  const first = { ...roots[0]!, operation: null };
  const other = { ...first, root: "/b", branchRoot: "/b" };
  vi.mocked(commands.vcsRoots).mockResolvedValue(ok([first, other]));
  useProject.setState({ project: git });
  await refreshNow();
  useVcs.setState({ branchesLoaded: true, branches: [main], stashesLoaded: true, stashes: [stash] });
  vi.spyOn(commands, "vcsStashes").mockResolvedValue(ok([stash]));
  vi.spyOn(commands, "vcsBranches").mockResolvedValue(ok([]));
  vi.mocked(commands.vcsRoots).mockResolvedValue(ok([first, { ...other, operation: "merge" }]));
  await refreshNow();
  await vi.waitFor(() => expect(useVcs.getState().branchRoot).toBe(other.root));
  expect(useVcs.getState()).toMatchObject({
    repo: other.root,
    branches: [],
    stashes: [],
    branchesLoaded: false,
    stashesLoaded: false,
  });
});

it("uses one status read for a batch delete, its watcher events and the removal confirmation", async () => {
  useProject.setState({ project: git });
  await refreshNow();
  const reads = vi.mocked(commands.vcsStatus).mock.calls.length;
  const thaw = freezeLocalChanges();
  scheduleRefresh(0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(commands.vcsStatus).toHaveBeenCalledTimes(reads);
  thaw();
  scheduleRefresh(0);
  await refreshNow();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(commands.vcsStatus).toHaveBeenCalledTimes(reads + 1);
});

it("tells each root's version control system and keys the selected one", async () => {
  const depot: VcsRoot = {
    root: "/a/depot",
    branchRoot: "/a/depot",
    kind: "perforce",
    head: "//depot/main",
    headCommit: null,
    operation: null,
    shallow: false,
  };
  vi.mocked(commands.vcsRoots).mockResolvedValue(ok([{ ...roots[0]!, operation: null }, depot]));
  useProject.setState({ project: git });
  await refreshNow();
  const { result } = renderHook(() => useVcsKind());

  expect(useVcs.getState().kinds).toEqual({ [git.root]: "git", [depot.root]: "perforce" });
  expect(getContext()).toMatchObject({ vcsKind: "git", vcsAnyGit: true });
  expect(result.current).toBe("git");
  expect(renderHook(() => useVcsKind(depot.root)).result.current).toBe("perforce");
  await selectRepo(depot.root);
  expect(getContext().vcsKind).toBe("perforce");
  await vi.waitFor(() => expect(result.current).toBe("perforce"));

  vi.mocked(commands.vcsRoots).mockResolvedValue(ok([depot]));
  await refreshNow();
  expect(getContext()).toMatchObject({ vcsKind: "perforce", vcsAnyGit: false });
});

it("serves a Subversion-only project with a working copy's default root fields", async () => {
  // What the host sends for a non-Git root: `VcsRoot::default()` plus kind, root and head.
  const wc: VcsRoot = {
    root: nonGit.root,
    branchRoot: nonGit.root,
    kind: "subversion",
    operation: null,
    interactiveRebase: false,
    head: "trunk",
    headCommit: null,
    shallow: false,
    lfs: false,
    uninitializedSubmodules: [],
    hasRemotes: null,
    resolvedConflicts: [],
  };
  const edited: FileStatus = { ...modified, path: "/b/src/edited.ts" };
  const trunk: BranchInfo = { head: "trunk", headCommit: null, upstream: null, ahead: 0, behind: 0, operation: null };
  vi.mocked(commands.vcsRoots).mockResolvedValue(ok([wc]));
  vi.mocked(commands.vcsStatus).mockResolvedValue(ok([edited]));
  vi.mocked(commands.vcsBranchInfo).mockResolvedValue(ok(trunk));
  vi.mocked(isTauri).mockReturnValue(true);
  useProject.setState({ project: nonGit });

  await vi.waitFor(() => expect(useVcs.getState().statusLoaded).toBe(true));
  expect(useVcs.getState()).toMatchObject({
    available: true,
    roots: [nonGit.root],
    repo: nonGit.root,
    kinds: { [nonGit.root]: "subversion" },
    heads: { [nonGit.root]: { head: "trunk", headCommit: null, shallow: false } },
    operations: {},
    hasRemotes: null,
    branch: trunk,
    error: null,
  });
  expect(useVcs.getState().byPath.get(edited.path)).toEqual(edited);
  expect(getContext()).toMatchObject({ vcsAvailable: true, vcsKind: "subversion", vcsAnyGit: false });
  expect(getContext()).toMatchObject({ vcsShallowRepositories: "", vcsLfsRepositories: false });
});

describe("VCS status ownership", () => {
  it.each([
    { command: "status", reopen: false },
    { command: "roots", reopen: false },
    { command: "status", reopen: true },
  ])("drops a late $command response after switching projects (reopen: $reopen)", async ({ command, reopen }) => {
    const response = deferred<void>();
    const request =
      command === "status"
        ? vi.mocked(commands.vcsStatus).mockReturnValueOnce(response.promise.then(() => ok(status)))
        : vi.mocked(commands.vcsRoots).mockReturnValueOnce(response.promise.then(() => ok(roots)));
    useProject.setState({ project: git });
    const refreshing = refreshNow();
    try {
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
      // Emulate desktop discovery of nested roots for the non-Git project; there are none.
      vi.mocked(isTauri).mockReturnValueOnce(true);
      vi.mocked(commands.vcsRoots).mockResolvedValueOnce(ok([]));
      useProject.setState({ project: nonGit });
      const current = reopen ? { ...git } : nonGit;
      if (reopen) useProject.setState({ project: current });
      const reset = useVcs.getState();
      expect(reset).toMatchObject({ root: current.root, status: [], branch: null, statusLoaded: false });

      response.resolve();
      await refreshing;

      expect(useProject.getState().project).toBe(current);
      expect.soft(useVcs.getState()).toEqual(reset);
      expect.soft(getFileDecoration(conflicted.path)).toBeUndefined();
      expect.soft(getFileDecoration(modified.path)).toBeUndefined();
      expect.soft(appeared).not.toHaveBeenCalled();
      expect.soft(cleared).not.toHaveBeenCalled();
    } finally {
      response.resolve();
      await refreshing;
    }
  });

  it("does not publish an old refresh error in the new project", async () => {
    const reply = deferred<Ok<FileStatus[]>>();
    const request = vi.mocked(commands.vcsStatus).mockReturnValueOnce(reply.promise);
    useProject.setState({ project: git });
    const refreshing = refreshNow();
    try {
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
      useProject.setState({ project: nonGit });
      const reset = useVcs.getState();

      reply.reject(new Error("project A's Git status failed"));
      await refreshing;

      expect(useVcs.getState()).toEqual(reset);
    } finally {
      reply.resolve(ok(status));
      await refreshing;
    }
  });

  it("does not enable VCS from a discovery started before reopening the same folder", async () => {
    const reply = deferred<Ok<VcsRoot[]>>();
    const request = vi.mocked(commands.vcsRoots).mockReturnValueOnce(reply.promise);
    const folder = { ...git, isGit: false };
    useProject.setState({ project: folder });
    vi.mocked(isTauri).mockReturnValueOnce(true);
    const discovering = discoverRoots();
    // Drain any incorrectly started full refresh before disposing.
    const refreshed = deferred<void>();
    const offRefresh = useVcs.subscribe((s, prev) => {
      if (prev.loading && !s.loading) refreshed.resolve();
    });
    try {
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
      useProject.setState({ project: nonGit });
      useProject.setState({ project: { ...folder } });

      reply.resolve(ok(roots));
      await discovering;
      if (useVcs.getState().loading) await refreshed.promise;

      expect.soft(useVcs.getState()).toMatchObject({ root: folder.root, available: false, roots: [], status: [] });
      expect.soft(commands.vcsStatus).not.toHaveBeenCalled();
    } finally {
      reply.resolve(ok([]));
      await discovering;
      if (useVcs.getState().loading) await refreshed.promise;
      offRefresh();
    }
  });

  it("checks refs on a metadata refresh, including one queued behind file changes", async () => {
    useProject.setState({ project: git });
    await refreshNow();
    const { refsVersion } = useVcs.getState();
    // An empty path batch falls back to reading the whole worktree's status.
    await refreshPathsNow([]);
    expect(useVcs.getState().refsVersion).toBe(refsVersion);
    const reply = deferred<Ok<FileStatus[]>>();
    vi.spyOn(commands, "vcsStatusPaths").mockReturnValueOnce(reply.promise);
    const changed = refreshPathsNow([modified.path]);
    const metadata = refreshNow();
    reply.resolve(ok([modified]));
    await Promise.all([changed, metadata]);
    expect(useVcs.getState().refsVersion).toBe(refsVersion + 1);
  });

  it("merges a path batch in place, and reads the whole status when the batch may have split a rename", async () => {
    useProject.setState({ project: git });
    await refreshNow();
    const reads = vi.mocked(commands.vcsStatus).mock.calls.length;
    const added: FileStatus = { ...modified, staged: "added", unstaged: null };
    vi.spyOn(commands, "vcsStatusPaths").mockResolvedValueOnce(ok([added]));
    await refreshPathsNow([modified.path]);
    expect(useVcs.getState().status).toEqual([conflicted, added]);
    expect(commands.vcsStatus).toHaveBeenCalledTimes(reads);

    // The scoped read itself reports a rename: only the full status has both ends of it.
    const renamed: FileStatus = { ...added, staged: "renamed", renamedFrom: "src/old.ts" };
    vi.mocked(commands.vcsStatus).mockResolvedValue(ok([conflicted, renamed]));
    vi.spyOn(commands, "vcsStatusPaths").mockResolvedValueOnce(ok([renamed]));
    await refreshPathsNow([modified.path]);
    expect(useVcs.getState().status).toEqual([conflicted, renamed]);
    expect(commands.vcsStatus).toHaveBeenCalledTimes(reads + 1);
  });

  it("drains a queued refresh for the new project without retrying the old incremental refresh", async () => {
    useProject.setState({ project: git });
    await refreshNow();
    const reply = deferred<Ok<FileStatus[]>>();
    const request = vi.spyOn(commands, "vcsStatusPaths").mockReturnValueOnce(reply.promise);
    const refreshing = refreshPathsNow([conflicted.path]);
    let next: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith([conflicted.path]));
      const nextBranch = { ...branch, head: "main", operation: null };
      vi.mocked(commands.vcsRoots).mockResolvedValue(
        ok([
          {
            root: nonGit.root,
            branchRoot: nonGit.root,
            kind: "git",
            head: nextBranch.head,
            headCommit: nextBranch.headCommit,
            operation: null,
          },
        ]),
      );
      vi.mocked(commands.vcsStatus).mockResolvedValue(ok([]));
      vi.mocked(commands.vcsBranchInfo).mockResolvedValue(ok(nextBranch));
      vi.mocked(isTauri).mockReturnValueOnce(true);
      useProject.setState({ project: { ...nonGit, isGit: true } });
      next = refreshNow();

      reply.resolve(ok([conflicted]));
      await Promise.all([refreshing, next]);

      expect(useVcs.getState()).toMatchObject({ root: nonGit.root, status: [], branch: nextBranch });
      expect(getFileDecoration(conflicted.path)).toBeUndefined();
      expect(commands.vcsStatus).toHaveBeenCalledTimes(2);
    } finally {
      reply.resolve(ok([]));
      await Promise.all([refreshing, next]);
    }
  });

  it("applies branch, changed files, decorations and conflict notifications for the active project", async () => {
    useProject.setState({ project: git });
    await refreshNow();

    expect(useVcs.getState()).toMatchObject({ root: git.root, roots: [git.root], branch, status, statusLoaded: true });
    expect(useVcs.getState().byPath).toEqual(new Map(status.map((file) => [file.path, file])));
    expect(getFileDecoration(conflicted.path)?.color).toBe("var(--vcs-conflict)");
    expect(getFileDecoration(modified.path)?.color).toBe("var(--vcs-modified)");
    expect(appeared).toHaveBeenCalledExactlyOnceWith([conflicted]);
    expect(cleared).not.toHaveBeenCalled();
  });

  it("clears the previous Git state when Directory Mappings removes the last repository", async () => {
    useProject.setState({ project: git });
    await refreshNow();
    expect(getFileDecoration(modified.path)?.color).toBe("var(--vcs-modified)");

    vi.mocked(commands.vcsRoots).mockResolvedValue(ok([]));
    vi.mocked(commands.vcsStatus).mockRejectedValue(new Error("project is not a git repository"));
    vi.mocked(commands.vcsBranchInfo).mockRejectedValue(new Error("repository was removed"));
    await refreshNow();

    expect(useVcs.getState()).toMatchObject({
      root: git.root,
      available: false,
      roots: [],
      repo: null,
      status: [],
      branch: null,
      branches: [],
      heads: {},
      operations: {},
      error: null,
    });
    expect(getFileDecoration(modified.path)).toBeUndefined();
  });

  it("refreshes branch lists and status when Directory Mappings removes the selected repository", async () => {
    useProject.setState({ project: git });
    await refreshNow();
    useVcs.setState({ branchesLoaded: true });
    const remaining = "/a/remaining";
    const remainingBranch: Branch = {
      name: "main",
      remote: false,
      current: true,
      upstream: null,
      ahead: 0,
      behind: 0,
      lastCommitMs: 0,
      commit: "def1234",
    };
    const remainingStatus = { ...modified, path: remaining + "/src/edited.ts" };
    vi.mocked(commands.vcsRoots).mockResolvedValue(
      ok([
        { root: remaining, branchRoot: remaining, kind: "git", head: "main", headCommit: "def1234", operation: null },
      ]),
    );
    vi.mocked(commands.vcsStatus).mockResolvedValue(ok([remainingStatus]));
    vi.mocked(commands.vcsBranchInfo).mockImplementation(async (repo) => {
      if (repo === git.root) throw new Error("repository was removed");
      return ok({ ...branch, head: "main", headCommit: "def1234", operation: null });
    });
    const listBranches = vi.spyOn(commands, "vcsBranches").mockImplementation(async (repo) => {
      if (repo === git.root) throw new Error("repository was removed");
      return ok([remainingBranch]);
    });

    await refreshNow();
    await vi.waitFor(() =>
      expect(useVcs.getState()).toMatchObject({
        available: true,
        roots: [remaining],
        repo: remaining,
        status: [remainingStatus],
        branches: [remainingBranch],
      }),
    );
    expect(listBranches).toHaveBeenLastCalledWith(remaining);
    expect(getFileDecoration(modified.path)).toBeUndefined();
    expect(getFileDecoration(remainingStatus.path)?.color).toBe("var(--vcs-modified)");
  });

  it("marks a single unavailable repository without dropping VCS availability and recovers when it returns", async () => {
    useProject.setState({ project: git });
    await refreshNow();
    expect(useVcs.getState()).toMatchObject({
      available: true,
      roots: [git.root],
      unavailableRoots: [],
      status,
      branch,
    });
    expect(getFileDecoration(modified.path)?.color).toBe("var(--vcs-modified)");

    vi.mocked(commands.vcsRoots).mockResolvedValueOnce(
      ok([
        {
          root: git.root,
          branchRoot: git.root,
          kind: "git",
          head: null,
          headCommit: null,
          operation: null,
          unavailable: true,
        },
      ]),
    );
    vi.mocked(commands.vcsStatus).mockRejectedValueOnce(new Error("git repository is no longer valid: /a"));
    vi.mocked(commands.vcsBranchInfo).mockRejectedValueOnce(new Error("git repository is no longer valid: /a"));

    await refreshNow();

    expect(useVcs.getState()).toMatchObject({
      available: true,
      root: git.root,
      roots: [],
      unavailableRoots: [git.root],
      repo: null,
      status: [],
      statusLoaded: true,
      branch: null,
      branchRoot: null,
      branches: [],
      stashes: [],
      heads: {},
      operations: {},
      error: null,
    });
    expect(getFileDecoration(modified.path)).toBeUndefined();
    expect(getFileDecoration(conflicted.path)).toBeUndefined();
    expect(cleared).toHaveBeenCalledOnce();

    vi.mocked(commands.vcsRoots).mockResolvedValueOnce(ok(roots));
    vi.mocked(commands.vcsStatus).mockResolvedValueOnce(ok([modified]));
    vi.mocked(commands.vcsBranchInfo).mockResolvedValueOnce(ok(branch));

    await refreshNow();

    expect(useVcs.getState()).toMatchObject({
      available: true,
      roots: [git.root],
      unavailableRoots: [],
      repo: git.root,
      status: [modified],
      branch,
      error: null,
    });
    expect(getFileDecoration(modified.path)?.color).toBe("var(--vcs-modified)");
  });

  it("switches to a healthy sibling repository when the primary or selected repository becomes unavailable", async () => {
    const healthy = "/a/healthy";
    const healthyBranch: Branch = {
      name: "main",
      remote: false,
      current: true,
      upstream: null,
      ahead: 0,
      behind: 0,
      lastCommitMs: 0,
      commit: "def1234",
    };
    const healthyInfo: BranchInfo = { ...branch, head: "main", headCommit: "def1234", operation: null };
    const healthyStatus: FileStatus = { ...modified, path: `${healthy}/src/edited.ts` };

    vi.mocked(commands.vcsRoots).mockResolvedValueOnce(
      ok([
        ...roots,
        {
          root: healthy,
          branchRoot: healthy,
          kind: "git",
          head: "main",
          headCommit: "def1234",
          operation: null,
          unavailable: false,
        },
      ]),
    );
    vi.mocked(commands.vcsStatus).mockResolvedValueOnce(ok([modified, healthyStatus]));
    vi.mocked(commands.vcsBranchInfo).mockResolvedValueOnce(ok(branch));

    useProject.setState({ project: git });
    await refreshNow();
    // Simulate repo === null (primary queried) when the primary root drops offline.
    useVcs.setState({ repo: null, branchesLoaded: true });

    vi.mocked(commands.vcsRoots).mockResolvedValue(
      ok([
        {
          root: git.root,
          branchRoot: git.root,
          kind: "git",
          head: null,
          headCommit: null,
          operation: null,
          unavailable: true,
        },
        {
          root: healthy,
          branchRoot: healthy,
          kind: "git",
          head: "main",
          headCommit: "def1234",
          operation: null,
          unavailable: false,
        },
      ]),
    );
    vi.mocked(commands.vcsStatus).mockResolvedValue(ok([healthyStatus]));
    vi.mocked(commands.vcsBranchInfo).mockImplementation(async (repo) => {
      if (!repo || repo === git.root) throw new Error("git repository is no longer valid");
      return ok(healthyInfo);
    });
    const listBranches = vi.spyOn(commands, "vcsBranches").mockImplementation(async (repo) => {
      if (!repo || repo === git.root) throw new Error("git repository is no longer valid");
      return ok([healthyBranch]);
    });

    await refreshNow();
    await vi.waitFor(() =>
      expect(useVcs.getState()).toMatchObject({
        available: true,
        roots: [healthy],
        unavailableRoots: [git.root],
        repo: healthy,
        status: [healthyStatus],
        branch: healthyInfo,
        branches: [healthyBranch],
        error: null,
      }),
    );
    expect(listBranches).toHaveBeenLastCalledWith(healthy);
  });

  it("preserves empty roots reference across repeated all-unavailable refreshes", async () => {
    useProject.setState({ project: git });
    vi.mocked(commands.vcsRoots).mockResolvedValue(
      ok([
        {
          root: git.root,
          branchRoot: git.root,
          kind: "git",
          head: null,
          headCommit: null,
          operation: null,
          unavailable: true,
        },
      ]),
    );
    vi.mocked(commands.vcsStatus).mockRejectedValue(new Error("git repository is no longer valid"));
    vi.mocked(commands.vcsBranchInfo).mockRejectedValue(new Error("git repository is no longer valid"));

    await refreshNow();
    const first = useVcs.getState();
    expect(first.roots).toEqual([]);
    expect(first.unavailableRoots).toEqual([git.root]);

    await refreshNow();
    const second = useVcs.getState();
    expect(second.roots).toBe(first.roots);
    expect(second.unavailableRoots).toBe(first.unavailableRoots);
    expect(second.heads).toBe(first.heads);
    expect(second.operations).toBe(first.operations);
  });

  it("looks for a deleted worktree again when the window is focused", async () => {
    const worktree = { ...roots[0]!, root: "/wt", branchRoot: "/wt" };
    useProject.setState({ project: git });
    vi.mocked(commands.vcsRoots).mockResolvedValue(ok([...roots, { ...worktree, unavailable: true, deleted: true }]));
    await refreshNow();
    expect(useVcs.getState()).toMatchObject({ unavailableRoots: ["/wt"], deletedRoots: ["/wt"] });

    vi.mocked(commands.vcsRoots).mockResolvedValue(ok([...roots, worktree]));
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(useVcs.getState().roots).toEqual([git.root, "/wt"]));
    expect(useVcs.getState()).toMatchObject({ unavailableRoots: [], deletedRoots: [] });
  });

  it("asks about the changed files only while a deleted worktree is remembered", async () => {
    const worktree = { ...roots[0]!, root: "/wt", branchRoot: "/wt" };
    useProject.setState({ project: git });
    vi.mocked(commands.vcsRoots).mockResolvedValue(ok([...roots, { ...worktree, unavailable: true, deleted: true }]));
    await refreshNow();
    const paths = vi.spyOn(commands, "vcsStatusPaths").mockResolvedValue(ok([modified]));
    vi.mocked(commands.vcsStatus).mockClear();

    await refreshPathsNow([modified.path]);
    expect(paths).toHaveBeenCalledOnce();
    expect(commands.vcsStatus).not.toHaveBeenCalled();

    // Unless one of them is in the worktree: it may be back.
    await refreshPathsNow(["/wt/README.md"]);
    expect(commands.vcsStatus).toHaveBeenCalledOnce();
  });

  it("recovers an unavailable sibling repository when refreshPathsNow receives an fsChanged batch", async () => {
    const sibling = "/a/sibling";
    const siblingStatus: FileStatus = { ...modified, path: `${sibling}/src/edited.ts` };
    useProject.setState({ project: git });
    vi.mocked(commands.vcsRoots).mockResolvedValueOnce(
      ok([
        ...roots,
        {
          root: sibling,
          branchRoot: sibling,
          kind: "git",
          head: null,
          headCommit: null,
          operation: null,
          unavailable: true,
        },
      ]),
    );
    await refreshNow();
    expect(useVcs.getState()).toMatchObject({ roots: [git.root], unavailableRoots: [sibling] });

    vi.mocked(commands.vcsRoots).mockResolvedValueOnce(
      ok([
        ...roots,
        {
          root: sibling,
          branchRoot: sibling,
          kind: "git",
          head: "main",
          headCommit: "def1234",
          operation: null,
          unavailable: false,
        },
      ]),
    );
    vi.mocked(commands.vcsStatus).mockResolvedValueOnce(ok([modified, siblingStatus]));

    await refreshPathsNow([`${sibling}/src/edited.ts`]);
    expect(useVcs.getState()).toMatchObject({
      roots: [git.root, sibling],
      unavailableRoots: [],
      status: [modified, siblingStatus],
    });
  });
});

it("never lists a Subversion root's lines from its server in a background refresh", async () => {
  const wc: VcsRoot = {
    ...roots[0]!,
    root: nonGit.root,
    branchRoot: nonGit.root,
    kind: "subversion",
    head: "trunk",
    headCommit: null,
    operation: null,
  };
  const trunk: BranchInfo = { head: "trunk", headCommit: null, upstream: null, ahead: 0, behind: 0, operation: null };
  vi.mocked(commands.vcsRoots).mockResolvedValue(ok([wc]));
  vi.mocked(commands.vcsStatus).mockResolvedValue(ok([]));
  vi.mocked(commands.vcsBranchInfo).mockResolvedValue(ok(trunk));
  const lines = vi.spyOn(commands, "vcsBranches").mockResolvedValue(ok([]));
  vi.mocked(isTauri).mockReturnValue(true);
  useProject.setState({ project: nonGit });
  await vi.waitFor(() => expect(useVcs.getState().statusLoaded).toBe(true));
  // The branches popup listed them once; refreshes after that do not ask the server again.
  useVcs.setState({ branchesLoaded: true });
  lines.mockClear();
  await refreshNow();
  await refreshNow();
  expect(lines).not.toHaveBeenCalled();

  // A Git repository's branches are local: refreshed as before.
  vi.mocked(commands.vcsRoots).mockResolvedValue(ok(roots));
  useProject.setState({ project: git });
  await vi.waitFor(() => expect(useVcs.getState().kinds[git.root]).toBe("git"));
  useVcs.setState({ branchesLoaded: true });
  lines.mockClear();
  await refreshNow();
  expect(lines).toHaveBeenCalled();
});

it("keeps the kind of the root selected while a refresh was running", async () => {
  const wc: VcsRoot = {
    ...roots[0]!,
    root: "/a/wc",
    branchRoot: "/a/wc",
    kind: "subversion",
    head: "trunk",
    headCommit: null,
    operation: null,
  };
  vi.mocked(commands.vcsRoots).mockResolvedValue(ok([roots[0]!, wc]));
  vi.mocked(isTauri).mockReturnValue(true);
  useProject.setState({ project: git });
  await vi.waitFor(() => expect(useVcs.getState().kinds["/a/wc"]).toBe("subversion"));
  useVcs.setState({ repo: git.root });
  const slow = deferred<Ok<FileStatus[]>>();
  vi.mocked(commands.vcsStatus).mockReturnValueOnce(slow.promise);
  const running = refreshNow();
  // The user picks the working copy while the refresh waits for its status.
  const selecting = selectRepo("/a/wc");
  expect(getContext().vcsKind).toBe("subversion");
  slow.resolve(ok(status));
  await running;
  expect(getContext().vcsKind).toBe("subversion");
  await selecting;
});

it("waits the whole delay for the first refresh queued after the store is installed again", async () => {
  vi.useFakeTimers();
  try {
    useProject.setState({ project: git });
    await vi.advanceTimersByTimeAsync(0);
    scheduleRefresh(200, false);
    await vi.advanceTimersByTimeAsync(100);
    // Hot reload or a test disposes the store with a refresh queued, then installs it again.
    dispose();
    dispose = installVcsStore();
    await vi.advanceTimersByTimeAsync(2000);
    const reads = vi.mocked(commands.vcsStatus).mock.calls.length;
    scheduleRefresh(200, false);
    await vi.advanceTimersByTimeAsync(199);
    expect(commands.vcsStatus).toHaveBeenCalledTimes(reads);
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.mocked(commands.vcsStatus).mock.calls.length).toBeGreaterThan(reads);
  } finally {
    vi.useRealTimers();
  }
});

it("waits the whole delay for the first refresh queued after switching projects", async () => {
  vi.useFakeTimers();
  try {
    useProject.setState({ project: git });
    await vi.advanceTimersByTimeAsync(0);
    scheduleRefresh(200, false);
    await vi.advanceTimersByTimeAsync(100);
    // The switch drops the queued refresh; the next one starts its own wait.
    useProject.setState({ project: { ...git, root: "/c", name: "c" } });
    await vi.advanceTimersByTimeAsync(2000);
    const reads = vi.mocked(commands.vcsStatus).mock.calls.length;
    scheduleRefresh(200, false);
    await vi.advanceTimersByTimeAsync(199);
    expect(commands.vcsStatus).toHaveBeenCalledTimes(reads);
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.mocked(commands.vcsStatus).mock.calls.length).toBeGreaterThan(reads);
  } finally {
    vi.useRealTimers();
  }
});

describe("a file saved in the editor", () => {
  const edited = "/a/src/edited.ts";
  const saved = (path = edited) => _emitEditorEvent({ type: "docSaved", doc: 1, path });
  const watched = (path = edited, ignoreRules: string[] = []) =>
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [path], removed: [], ignoreRules });
  const reads = () =>
    vi.mocked(commands.vcsStatusPaths).mock.calls.length + vi.mocked(commands.vcsStatus).mock.calls.length;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(commands, "vcsStatusPaths").mockImplementation(async (paths) =>
      ok([modified].filter((f) => paths.includes(f.path))),
    );
    vi.spyOn(commands, "fsCanonicalize").mockImplementation(async (path) => ok(path.replace("/a/link/", "/a/src/")));
    vi.mocked(commands.vcsStatus).mockResolvedValue(ok([]));
    useProject.setState({ project: git });
    await refreshNow();
    vi.mocked(commands.vcsStatus).mockClear();
  });
  afterEach(() => vi.useRealTimers());

  const listed = () => useVcs.getState().status.map((f) => f.path);

  it("is listed when the watcher reports nothing", async () => {
    saved();
    await vi.advanceTimersByTimeAsync(1000);
    expect(listed()).toEqual([edited]);
    expect(reads()).toBe(1);
  });

  it("is listed under its real path when it was opened through a linked folder", async () => {
    saved("/a/link/edited.ts");
    await vi.advanceTimersByTimeAsync(1000);
    expect(listed()).toEqual([edited]);
    expect(reads()).toBe(1);
  });

  it.each([0, 100, 300, 450])("reads the status once when the watcher reports it %i ms later", async (ms) => {
    saved();
    await vi.advanceTimersByTimeAsync(ms);
    watched();
    await vi.advanceTimersByTimeAsync(3000);
    expect(listed()).toEqual([edited]);
    expect(reads()).toBe(1);
  });

  it("reads the status once when the watcher reports it before the save returns", async () => {
    watched();
    await vi.advanceTimersByTimeAsync(100);
    saved();
    await vi.advanceTimersByTimeAsync(150);
    // The save doesn't put off the read the watcher queued.
    expect(reads()).toBe(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(reads()).toBe(1);
  });

  it("reads the status once for Save All", async () => {
    const paths = [edited, "/a/src/b.ts", "/a/src/c.ts"];
    paths.forEach((path) => saved(path));
    await vi.advanceTimersByTimeAsync(3000);
    expect(reads()).toBe(1);
    expect(vi.mocked(commands.vcsStatusPaths).mock.calls[0]![0]).toEqual(expect.arrayContaining(paths));
  });

  it.each(["/a/.gitignore", "/a/.ignore", "/a/.git/info/exclude"])("re-reads every file for %s", async (path) => {
    saved(path);
    await vi.advanceTimersByTimeAsync(3000);
    expect(commands.vcsStatus).toHaveBeenCalledOnce();
    expect(commands.vcsStatusPaths).not.toHaveBeenCalled();
  });

  it("re-reads every file once when the watcher reports the ignore rules too", async () => {
    saved("/a/.gitignore");
    await vi.advanceTimersByTimeAsync(100);
    watched("/a/.gitignore", ["/a"]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(reads()).toBe(1);
  });

  it("is listed when it was saved during the first status read", async () => {
    useProject.setState({ project: nonGit });
    useProject.setState({ project: git });
    const info = deferred<Ok<BranchInfo>>();
    vi.mocked(commands.vcsBranchInfo).mockReturnValueOnce(info.promise);
    const first = refreshNow();
    expect(commands.vcsStatus).toHaveBeenCalledOnce();
    vi.mocked(commands.vcsStatus).mockResolvedValue(ok([modified]));
    saved();
    await vi.advanceTimersByTimeAsync(1000);
    info.resolve(ok(branch));
    await first;
    await vi.advanceTimersByTimeAsync(3000);
    expect(listed()).toEqual([edited]);
  });

  it("reads every repository when it is in one that was unavailable", async () => {
    vi.mocked(commands.vcsRoots).mockResolvedValue(ok([...roots, { ...roots[0]!, root: "/b2", unavailable: true }]));
    await refreshNow();
    expect(useVcs.getState().unavailableRoots).toEqual(["/b2"]);
    vi.mocked(commands.vcsStatus).mockClear();
    saved("/b2/x.ts");
    await vi.advanceTimersByTimeAsync(3000);
    expect(commands.vcsStatus).toHaveBeenCalledOnce();
  });

  it("reads the status once when its real path is slow to resolve", async () => {
    vi.mocked(commands.fsCanonicalize).mockImplementation(
      (path) => new Promise((resolve) => setTimeout(() => resolve(ok(path)), 1500)),
    );
    saved();
    await vi.advanceTimersByTimeAsync(100);
    watched();
    await vi.advanceTimersByTimeAsync(3000);
    expect(reads()).toBe(1);
  });

  it.each(["/elsewhere/notes.txt", "/a/.git/config"])("reads nothing for %s", async (path) => {
    saved(path);
    await vi.advanceTimersByTimeAsync(3000);
    expect(reads()).toBe(0);
  });

  it.each([
    ["the store is disposed", () => dispose()],
    [
      "the project was opened again",
      () => {
        useProject.setState({ project: nonGit });
        useProject.setState({ project: git });
      },
    ],
  ])("ignores a real path that arrives after %s", async (_, leave) => {
    const real = deferred<Ok<string>>();
    vi.mocked(commands.fsCanonicalize).mockReturnValue(real.promise);
    saved("/a/link/edited.ts");
    expect(commands.fsCanonicalize).toHaveBeenCalledOnce();
    leave();
    real.resolve(ok(edited));
    await vi.advanceTimersByTimeAsync(3000);
    expect(reads()).toBe(0);
  });
});

describe("a failed read of the changes", () => {
  const denied = new Error("Permission denied");
  const statusError = () => useVcs.getState().statusError;
  const second: VcsRoot = { ...roots[0]!, root: "/a/lib", branchRoot: "/a/lib", operation: null };

  beforeEach(async () => {
    useProject.setState({ project: git });
    await refreshNow();
  });

  it.each(["vcsRoots", "vcsStatus"] as const)("marks the list kept from before until %s answers", async (command) => {
    vi.mocked(commands[command]).mockRejectedValueOnce(denied);
    await refreshNow();
    expect(useVcs.getState()).toMatchObject({ status, statusError: "Permission denied", error: "Permission denied" });
    // Publishing rows without a read (a conflict resolved in the editor) verifies nothing.
    applyStatus(status, branch);
    expect(statusError()).toBe("Permission denied");
    await refreshNow();
    expect(useVcs.getState()).toMatchObject({ statusError: null, error: null });
  });

  it("does not mark a list that was read when only the branch lookup failed", async () => {
    vi.mocked(commands.vcsBranchInfo).mockRejectedValueOnce(denied);
    vi.mocked(commands.vcsStatus).mockResolvedValue(ok([modified]));
    await refreshNow();
    expect(useVcs.getState()).toMatchObject({ status: [modified], statusError: null, error: "Permission denied" });
  });

  it("marks it after a path batch only when the whole read fails too", async () => {
    const paths = vi.spyOn(commands, "vcsStatusPaths").mockRejectedValue(denied);
    await refreshPathsNow([modified.path]);
    expect(statusError()).toBeNull();

    vi.mocked(commands.vcsStatus).mockRejectedValue(denied);
    await refreshPathsNow([modified.path]);
    expect(statusError()).toBe("Permission denied");

    // Rows of a few paths say nothing about the others.
    paths.mockClear().mockResolvedValue(ok([modified]));
    await refreshPathsNow([modified.path]);
    expect(paths).not.toHaveBeenCalled();
    expect(statusError()).toBe("Permission denied");
    vi.mocked(commands.vcsStatus).mockResolvedValue(ok([modified]));
    await refreshPathsNow([modified.path]);
    expect(useVcs.getState()).toMatchObject({ status: [modified], statusError: null });
  });

  it("marks it after a failed read of one repository, and then reads them all", async () => {
    vi.mocked(commands.vcsRoots).mockResolvedValue(ok([...roots, second]));
    await refreshNow();
    const scoped = vi.spyOn(commands, "vcsStatusPaths").mockRejectedValue(denied);
    emitLocalIdeEvent({ type: "vcsChanged", root: second.root });
    await vi.waitFor(() => expect(statusError()).toBe("Permission denied"));
    await vi.waitFor(() => expect(useVcs.getState().loading).toBe(false));

    scoped.mockClear().mockResolvedValue(ok([]));
    const reads = vi.mocked(commands.vcsStatus).mock.calls.length;
    emitLocalIdeEvent({ type: "vcsChanged", root: second.root });
    await vi.waitFor(() => expect(statusError()).toBeNull());
    expect(scoped).not.toHaveBeenCalled();
    expect(commands.vcsStatus).toHaveBeenCalledTimes(reads + 1);
  });

  it("is forgotten in another project, where a late failure of this one does not count", async () => {
    vi.mocked(commands.vcsStatus).mockRejectedValue(denied);
    await refreshNow();
    const late = deferred<Ok<FileStatus[]>>();
    vi.mocked(commands.vcsStatus).mockReturnValueOnce(late.promise);
    const refreshing = refreshNow();
    useProject.setState({ project: nonGit });
    const switched = statusError();
    late.reject(denied);
    await refreshing;
    expect([switched, statusError()]).toEqual([null, null]);
  });

  it.each([true, false])("waits for the read that replaces one for a removed repository (ok: %s)", async (readable) => {
    vi.mocked(commands.vcsRoots).mockResolvedValue(ok([second]));
    const rest = { ...modified, path: "/a/lib/edited.ts", relPath: "edited.ts" };
    vi.mocked(commands.vcsStatus).mockResolvedValueOnce(ok([rest]));
    if (readable) vi.mocked(commands.vcsStatus).mockResolvedValue(ok([rest]));
    else vi.mocked(commands.vcsStatus).mockRejectedValue(denied);
    await refreshNow();
    expect(useVcs.getState()).toMatchObject(
      readable ? { repo: second.root, status: [rest], statusError: null } : { statusError: "Permission denied" },
    );
  });
});

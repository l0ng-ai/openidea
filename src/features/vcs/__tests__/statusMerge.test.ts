import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileStatus } from "@/bindings";
import { commands } from "@/platform/ipc";
import {
  mergeRepoStatus,
  mergeScoped,
  mergeStatus,
  pairsRenames,
  schedulePathsRefresh,
  scheduleRepoRefresh,
  useVcs,
} from "../store";

const file = (
  path: string,
  relPath = path.slice("/r/".length),
  unstaged: FileStatus["unstaged"] = "modified",
): FileStatus => ({
  path,
  relPath,
  staged: null,
  unstaged,
  renamedFrom: null,
});

describe("mergeStatus", () => {
  it("replaces the entry of a path the batch re-read", () => {
    const merged = mergeStatus([file("/r/a", "a", "modified")], ["/r/a"], [file("/r/a", "a", "added")]);
    expect(merged).toEqual([file("/r/a", "a", "added")]);
  });

  it("drops a path that is no longer changed", () => {
    expect(mergeStatus([file("/r/a", "a")], ["/r/a"], [])).toEqual([]);
  });

  it("drops everything below a directory the batch names, as a removed directory arrives", () => {
    const base = [file("/r/dir/x", "dir/x"), file("/r/dir/y", "dir/y"), file("/r/keep", "keep")];
    expect(mergeStatus(base, ["/r/dir"], []).map((f) => f.relPath)).toEqual(["keep"]);
  });

  it("adds a file the batch found, in path order", () => {
    const base = [file("/r/b", "b")];
    const merged = mergeStatus(base, ["/r/a"], [file("/r/a", "a", "untracked")]);
    expect(merged.map((f) => f.relPath)).toEqual(["a", "b"]);
  });

  it("matches whole segments only, so a sibling name is not swallowed", () => {
    const base = [file("/r/src/a.txt.bak", "src/a.txt.bak")];
    expect(mergeStatus(base, ["/r/src/a.txt"], []).map((f) => f.relPath)).toEqual(["src/a.txt.bak"]);
  });

  it("replaces an entry the read answered for even when the batch did not name it", () => {
    const merged = mergeStatus(
      [file("/r/a[1]"), file("/r/a1")],
      ["/r/a[1]"],
      [file("/r/a[1]"), file("/r/a1", "a1", "added")],
    );
    expect(merged.map((f) => [f.relPath, f.unstaged])).toEqual([
      ["a1", "added"],
      ["a[1]", "modified"],
    ]);
  });

  it("keeps entries outside the batch untouched", () => {
    const base = [file("/r/a", "a"), file("/r/z", "z")];
    expect(mergeStatus(base, ["/r/a"], [file("/r/a", "a", "added")]).map((f) => f.relPath)).toEqual(["a", "z"]);
  });
});

describe("pairsRenames", () => {
  const staged = (path: string, kind: FileStatus["staged"], renamedFrom: string | null = null): FileStatus => ({
    ...file(path),
    staged: kind,
    unstaged: null,
    renamedFrom,
  });

  it("mergeScoped merges like mergeStatus, or returns null when the read may have split a rename", () => {
    const base = [
      file("/r/dir/a", "dir/a"),
      file("/r/dir-b", "dir-b"),
      file("/other/x", "x"),
      file("/r/x", "x"),
      file("/r/answered", "answered"),
      staged("/r/old.txt", "deleted"),
    ];
    const cases: [string[], FileStatus[]][] = [
      [["/r/dir"], [file("/r/dir/c", "dir/c", "added"), file("/r/answered", "answered", "untracked")]],
      [["/r/dir/"], []],
      [["/r/new.txt"], [staged("/r/new.txt", "added")]],
      [["/r/b.txt"], [staged("/r/b.txt", "renamed", "a.txt")]],
    ];
    for (const [changed, fresh] of cases) {
      expect(mergeScoped(base, changed, fresh)).toEqual(
        pairsRenames(base, changed, fresh) ? null : mergeStatus(base, changed, fresh),
      );
    }
    expect(mergeScoped(base, ["/r/new.txt"], [staged("/r/new.txt", "added")])).toBeNull();
    expect(mergeScoped(base, ["/r/dir"], [])?.map((f) => f.path)).toEqual([
      "/r/answered",
      "/r/dir-b",
      "/r/old.txt",
      "/other/x",
      "/r/x",
    ]);
  });

  it("takes the full status when the batch touches either side of a staged rename", () => {
    const base = [staged("/r/b.txt", "renamed", "a.txt")];
    // `git status -- b.txt` reports the rename's target as an addition and drops `a.txt`.
    expect(pairsRenames(base, ["/r/b.txt"], [staged("/r/b.txt", "added")])).toBe(true);
    expect(pairsRenames(base, ["/r/a.txt"], [])).toBe(true);
    expect(pairsRenames(base, ["/r"], [])).toBe(true);
  });

  it("finds the source of a staged rename whose path is spelled like the disk", () => {
    // macOS file APIs write "é" decomposed where Git stores it composed.
    const name = "Résumé.txt";
    const base = [{ ...staged(`/r/${name.normalize("NFD")}`, "renamed", "a.txt"), relPath: name.normalize("NFC") }];
    expect(pairsRenames(base, ["/r/a.txt"], [])).toBe(true);
  });

  it("takes the full status when the read itself reports a rename", () => {
    expect(pairsRenames([], ["/r/b.txt", "/r/a.txt"], [staged("/r/b.txt", "renamed", "a.txt")])).toBe(true);
  });

  it("takes the full status when an addition and a deletion could pair across the batch", () => {
    expect(pairsRenames([staged("/r/old.txt", "deleted")], ["/r/new.txt"], [staged("/r/new.txt", "added")])).toBe(true);
    expect(pairsRenames([staged("/r/new.txt", "added")], ["/r/old.txt"], [staged("/r/old.txt", "deleted")])).toBe(true);
  });

  it("keeps the scoped read for plain edits", () => {
    const base = [staged("/r/b.txt", "renamed", "a.txt"), file("/r/c.txt")];
    expect(pairsRenames(base, ["/r/c.txt"], [file("/r/c.txt")])).toBe(false);
    expect(pairsRenames([staged("/r/new.txt", "added")], ["/r/new.txt"], [staged("/r/new.txt", "added")])).toBe(false);
  });
});

describe("mergeRepoStatus", () => {
  it("drops a clean submodule's gitlink and files without touching its parent's other rows", () => {
    const roots = ["/ws", "/ws/module", "/ws/sibling"];
    const parent = file("/ws/parent.ts", "parent.ts");
    const sibling = file("/ws/sibling/s.ts", "s.ts");
    const base = [parent, file("/ws/module", "module"), file("/ws/module/m.ts", "m.ts"), sibling];
    expect(mergeRepoStatus(base, roots, ["/ws/module"], [])).toEqual([parent, sibling]);
  });

  it("replaces only rows owned by the changed repository and preserves sibling and nested repos", () => {
    const roots = ["/ws/parent", "/ws/parent/nested", "/ws/other"];
    const base = [
      file("/ws/parent/a.ts", "a.ts"),
      file("/ws/parent/nested/n.ts", "n.ts"),
      file("/ws/other/o.ts", "o.ts"),
    ];
    const merged = mergeRepoStatus(base, roots, ["/ws/parent"], [file("/ws/parent/b.ts", "b.ts", "added")]);
    expect(merged.map((f) => f.path)).toEqual(["/ws/parent/b.ts", "/ws/parent/nested/n.ts", "/ws/other/o.ts"]);
  });
});

describe("scheduleRepoRefresh", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("uses vcsStatusPaths for a single-repo vcsChanged event in a multi-repo workspace", async () => {
    vi.useFakeTimers();
    const roots = ["/ws/repo-a", "/ws/repo-b"];
    const statusPathsSpy = vi
      .spyOn(commands, "vcsStatusPaths")
      .mockResolvedValue({ status: "ok", data: [file("/ws/repo-a/updated.ts", "updated.ts", "added")] });
    const fullStatusSpy = vi.spyOn(commands, "vcsStatus").mockResolvedValue({ status: "ok", data: [] });
    vi.spyOn(commands, "vcsRoots").mockResolvedValue({
      status: "ok",
      data: roots.map((r) => ({
        root: r,
        kind: "git" as const,
        head: "main",
        headCommit: "abc",
        operation: null,
        hasRemotes: false,
        unavailable: false,
        shallow: false,
        interactiveRebase: false,
        lfs: false,
        uninitializedSubmodules: [],
        resolvedConflicts: [],
        branchRoot: r,
      })),
    });
    vi.spyOn(commands, "vcsBranchInfo").mockResolvedValue({
      status: "ok",
      data: { head: "main", headCommit: "abc", upstream: null, ahead: 0, behind: 0, operation: null },
    });

    useVcs.setState({
      available: true,
      statusLoaded: true,
      roots,
      repo: "/ws/repo-a",
      unavailableRoots: [],
      status: [file("/ws/repo-a/old.ts", "old.ts"), file("/ws/repo-b/keep.ts", "keep.ts")],
      byPath: new Map(),
      branchesLoaded: false,
      stashesLoaded: false,
    });

    scheduleRepoRefresh("/ws/repo-a", 10);
    await vi.advanceTimersByTimeAsync(20);

    expect(statusPathsSpy).toHaveBeenCalledWith(["/ws/repo-a"]);
    expect(fullStatusSpy).not.toHaveBeenCalled();
    expect(useVcs.getState().status.map((f) => f.path)).toEqual(["/ws/repo-b/keep.ts", "/ws/repo-a/updated.ts"]);
  });
});

describe("refreshes during a steady stream of watcher batches", () => {
  afterEach(async () => {
    // Let the last queued refresh run, so the next test starts with no timer armed.
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function twoRepos(roots = ["/ws/repo-a", "/ws/repo-b"]) {
    vi.useFakeTimers();
    const statusPaths = vi.spyOn(commands, "vcsStatusPaths").mockResolvedValue({ status: "ok", data: [] });
    const fullStatus = vi.spyOn(commands, "vcsStatus").mockResolvedValue({ status: "ok", data: [] });
    vi.spyOn(commands, "vcsRoots").mockResolvedValue({
      status: "ok",
      data: roots.map((root) => ({
        root,
        kind: "git" as const,
        head: "main",
        headCommit: "abc",
        operation: null,
        hasRemotes: false,
        unavailable: false,
        shallow: false,
        interactiveRebase: false,
        lfs: false,
        uninitializedSubmodules: [],
        resolvedConflicts: [],
        branchRoot: root,
      })),
    });
    vi.spyOn(commands, "vcsBranchInfo").mockResolvedValue({
      status: "ok",
      data: { head: "main", headCommit: "abc", upstream: null, ahead: 0, behind: 0, operation: null },
    });
    useVcs.setState({
      available: true,
      statusLoaded: true,
      roots,
      repo: roots[0],
      unavailableRoots: [],
      status: [file(`${roots[0]}/old.ts`, "old.ts")],
      byPath: new Map(),
      branchesLoaded: false,
      stashesLoaded: false,
    });
    return () => statusPaths.mock.calls.length + fullStatus.mock.calls.length;
  }

  // Reading a nested Git root answers for the files in that repository and the parent's gitlink.
  function nestedRepos() {
    twoRepos(["/ws", "/ws/module"]);
    const keep = file("/ws/module/keep.ts", "keep.ts");
    const staged: FileStatus = { ...keep, staged: "modified", unstaged: null };
    const link = file("/ws/module", "module");
    const parent = file("/ws/parent.ts", "parent.ts");
    vi.mocked(commands.vcsStatus).mockResolvedValue({ status: "ok", data: [staged, link, parent] });
    vi.mocked(commands.vcsStatusPaths).mockImplementation(async (paths) => ({
      status: "ok",
      data: paths.includes("/ws/module") ? [staged, link] : [],
    }));
    useVcs.setState({ status: [keep, parent], kinds: { "/ws": "git", "/ws/module": "git" } });
    return [staged, link, parent];
  }

  // A file written every 200 ms: the watcher (100 ms quiet window) sends a batch every 200 ms.
  async function batchesEvery200ms(ms: number) {
    for (let t = 0; t < ms; t += 200) {
      schedulePathsRefresh(["/ws/repo-b/app.log"], 250);
      // oxlint-disable-next-line no-await-in-loop -- each batch arrives 200 ms after the previous one
      await vi.advanceTimersByTimeAsync(200);
    }
  }

  it("still refreshes a repository named by vcsChanged", async () => {
    twoRepos();
    // The refresh covers both repositories (repo-a's root and repo-b's batch): one full read.
    vi.mocked(commands.vcsStatus).mockResolvedValue({
      status: "ok",
      data: [file("/ws/repo-a/committed.ts", "committed.ts")],
    });
    // repo-a's .git changed (a commit or checkout outside the IDE).
    scheduleRepoRefresh("/ws/repo-a", 200);
    await batchesEvery200ms(1200);
    expect(useVcs.getState().status.map((f) => f.path)).toContain("/ws/repo-a/committed.ts");
  });

  it("still reads a file edited in another repository", async () => {
    twoRepos();
    vi.mocked(commands.vcsStatusPaths).mockImplementation(async (paths) => ({
      status: "ok",
      data: paths.includes("/ws/repo-a/edited.ts") ? [file("/ws/repo-a/edited.ts", "edited.ts")] : [],
    }));
    schedulePathsRefresh(["/ws/repo-a/edited.ts"], 250);
    await batchesEvery200ms(1200);
    expect(useVcs.getState().status.map((f) => f.path)).toContain("/ws/repo-a/edited.ts");
  });

  it("refreshes only the nested Git root after its own vcsChanged, including its gitlink", async () => {
    const expected = nestedRepos();
    scheduleRepoRefresh("/ws/module", 200);
    await vi.advanceTimersByTimeAsync(2000);
    expect(commands.vcsStatusPaths).toHaveBeenCalledWith(["/ws/module"]);
    expect(commands.vcsStatus).not.toHaveBeenCalled();
    expect(useVcs.getState().status).toEqual(expected);
  });

  it.each(["/ws", "/ws/module"])("uses a full refresh when %s is a Subversion working copy", async (svn) => {
    nestedRepos();
    useVcs.setState((s) => ({ kinds: { ...s.kinds, [svn]: "subversion" } }));
    scheduleRepoRefresh("/ws/module", 200);
    await vi.advanceTimersByTimeAsync(2000);
    expect(commands.vcsStatus).toHaveBeenCalledOnce();
    expect(commands.vcsStatusPaths).not.toHaveBeenCalled();
  });

  it("keeps a nested repository's changes when its vcsChanged lands between batches", async () => {
    nestedRepos();
    for (let t = 0; t < 1200; t += 50) {
      if (t % 200 === 0) schedulePathsRefresh(["/ws/module/app.log"], 250);
      if (t === 900) scheduleRepoRefresh("/ws/module", 200);
      if (t === 1050) schedulePathsRefresh(["/ws/outer.txt"], 250);
      // oxlint-disable-next-line no-await-in-loop -- events arrive in this order
      await vi.advanceTimersByTimeAsync(50);
    }
    await vi.advanceTimersByTimeAsync(2000);
    expect(useVcs.getState().status.map((f) => f.path)).toContain("/ws/module/keep.ts");
  });

  it("reads only the batched paths when a slow read's follow-up already took them", async () => {
    const calls = twoRepos();
    vi.mocked(commands.vcsStatusPaths).mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ status: "ok", data: [] }), 1500)),
    );
    // The last batch (2.4 s) arms a timer for 2.65 s; the follow-up of the read started at 1 s
    // takes that batch at 2.5 s.
    await batchesEvery200ms(2600);
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls()).toBeGreaterThan(0);
    expect(commands.vcsStatus).not.toHaveBeenCalled();
  });

  it("refreshes about once a second, not once per batch", async () => {
    const calls = twoRepos();
    await batchesEvery200ms(5000);
    expect(calls()).toBeGreaterThanOrEqual(4);
    expect(calls()).toBeLessThanOrEqual(5);
  });

  it("still waits the whole delay after a single batch", async () => {
    const calls = twoRepos();
    schedulePathsRefresh(["/ws/repo-b/app.log"], 250);
    await vi.advanceTimersByTimeAsync(249);
    expect(calls()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls()).toBe(1);
  });
});

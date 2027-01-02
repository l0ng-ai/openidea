import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileStatus } from "@/bindings";

const ipc = vi.hoisted(() => ({ branchInfo: vi.fn(), commitRefs: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: { ...real.commands, vcsBranchInfo: ipc.branchInfo, vcsCommitRefs: ipc.commitRefs },
  };
});

import { emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { getFileDecoration } from "@/workbench/contributions";
import { changedByRoot, installRootSync, rootBranchSuffix, rootSyncSuffix, type RootBranchInfo } from "../rootSync";
import { useVcs } from "../store";

const info = (
  head: string | null,
  upstream: string | null,
  ahead = 0,
  behind = 0,
  extra: Partial<RootBranchInfo> = {},
): RootBranchInfo => ({
  head,
  headCommit: "6709906a1b2",
  upstream,
  ahead,
  behind,
  operation: null,
  ...extra,
});

const detached = { text: "6709906", color: "var(--fg-muted)", label: "Detached HEAD at 6709906a1b2" };

const COLORS = {
  withRemote: "var(--git-master-with-remote, var(--fg-muted))",
  withoutRemote: "var(--git-master-without-remote, var(--fg-muted))",
  tracking: "var(--git-tracking-branch, var(--fg-muted))",
  local: "var(--git-local-branch, var(--fg-muted))",
};

/** The font style / effect channels every suffix segment now carries. */
const styleOf = (attr: string) => ({
  fontWeight: `var(--git-${attr}-bold, inherit)`,
  fontStyle: `var(--git-${attr}-italic, inherit)`,
  textDecoration: `var(--git-${attr}-effect, none)`,
  textDecorationThickness: `var(--git-${attr}-effect-thickness, auto)`,
});

describe("rootBranchSuffix", () => {
  it("is the branch name alone, without sync or working-tree markers", () => {
    expect(rootBranchSuffix(info("main", "origin/main", 1, 3))).toEqual({
      text: "main",
      color: COLORS.withRemote,
      ...styleOf("master-with-remote"),
    });
    expect(rootBranchSuffix(info("feature", null))).toEqual({
      text: "feature",
      color: COLORS.local,
      ...styleOf("local-branch"),
    });
  });

  it("uses the tracking and master-without-remote colours", () => {
    expect(rootBranchSuffix(info("dev", "origin/dev"))?.color).toBe(COLORS.tracking);
    expect(rootBranchSuffix(info("master", null))?.color).toBe(COLORS.withoutRemote);
  });

  it("shows the tag or short commit for a detached HEAD, muted with a tooltip", () => {
    expect(rootBranchSuffix(info(null, null))).toEqual(detached);
    expect(rootBranchSuffix(info(null, null, 0, 0, { detachedTag: "v1.46.0" }))).toEqual({
      text: "v1.46.0",
      color: "var(--fg-muted)",
      label: "Detached HEAD at 6709906a1b2",
    });
    expect(rootBranchSuffix(info(null, null, 0, 0, { headCommit: null }))).toBeNull();
  });
});

describe("changedByRoot", () => {
  const file = (path: string, staged: FileStatus["staged"], unstaged: FileStatus["unstaged"]): FileStatus => ({
    path,
    relPath: path,
    staged,
    unstaged,
    renamedFrom: null,
  });
  const untracked = Array.from({ length: 50 }, (_, i) => file(`/p/new-${i}.txt`, null, "untracked"));

  it("counts untracked files by default", () => {
    const out = changedByRoot(
      [file("/p/a.ts", null, "modified"), file("/p/b.ts", null, "modified"), ...untracked],
      ["/p"],
    );
    expect(out.get("/p")).toBe(52);
  });

  it("leaves plain untracked files out when asked, keeping staged additions and git rm --cached deletions", () => {
    const out = changedByRoot(
      [
        file("/p/a.ts", null, "modified"),
        file("/p/b.ts", null, "modified"),
        // git add: staged addition, nothing unstaged.
        file("/p/added.ts", "added", null),
        // git rm --cached on a tracked file: staged deletion plus the file still on disk as untracked.
        file("/p/removed.ts", "deleted", "untracked"),
        file("/p/ignored.log", null, "ignored"),
        ...untracked,
      ],
      ["/p"],
      false,
    );
    expect(out.get("/p")).toBe(4);
    expect(changedByRoot(untracked, ["/p"], false).get("/p")).toBeUndefined();
  });
});

describe("installRootSync", () => {
  const enable = (on: boolean) =>
    useProject.setState({ settings: { vcs: { git: { showBranchInProjectView: on } } } } as never);
  const gitChanged = () => emitLocalIdeEvent({ type: "vcsChanged", root: "/p" });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 400));
  let dispose: () => void;

  beforeEach(() => {
    ipc.branchInfo.mockReset().mockImplementation(async (root: string) => ({
      status: "ok",
      data: root === "/p" ? info("main", "origin/main", 1, 0) : info("dev", null),
    }));
    useVcs.setState({ available: true, roots: ["/p", "/p/lib"], kinds: {}, status: [] });
  });

  afterEach(() => {
    dispose?.();
    useProject.setState({ settings: null });
  });

  it("is on by default in a workspace with several repositories", async () => {
    dispose = installRootSync();
    await vi.waitFor(() =>
      expect(getFileDecoration("/p")?.suffix).toEqual([
        { text: "main", color: COLORS.withRemote, ...styleOf("master-with-remote") },
      ]),
    );
    expect(getFileDecoration("/p/lib")?.suffix).toEqual([
      { text: "dev", color: COLORS.local, ...styleOf("local-branch") },
    ]);
    expect(getFileDecoration("/p")?.suffixColor).toBe("var(--git-local-branch, var(--fg-muted))");
    expect(ipc.branchInfo).toHaveBeenCalledWith("/p");
    expect(ipc.branchInfo).toHaveBeenCalledWith("/p/lib");
  });

  it("shows a single-repository project's branch when the setting is on", async () => {
    enable(true);
    useVcs.setState({ roots: ["/p"] });
    dispose = installRootSync();
    await vi.waitFor(() =>
      expect(getFileDecoration("/p")?.suffix).toEqual([
        { text: "main", color: COLORS.withRemote, ...styleOf("master-with-remote") },
      ]),
    );
    expect(ipc.branchInfo).toHaveBeenCalledWith("/p");
  });

  it("decorates only Git roots in mixed projects, one repository included", async () => {
    useVcs.setState({ kinds: { "/p/lib": "subversion", "/p/web": "perforce" } });
    dispose = installRootSync();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix?.[0]?.text).toBe("main"));
    expect(ipc.branchInfo).toHaveBeenCalledTimes(1);
    expect(getFileDecoration("/p/lib")?.suffix).toBeUndefined();
    expect(getFileDecoration("/p/web")?.suffix).toBeUndefined();
    useVcs.setState({ kinds: { "/p/lib": "subversion" }, roots: ["/p", "/p/lib", "/p/web"] });
    await vi.waitFor(() => expect(getFileDecoration("/p/web")?.suffix?.[0]?.text).toBe("dev"));
    expect(getFileDecoration("/p/lib")?.suffix).toBeUndefined();
    useVcs.setState({ kinds: { "/p/lib": "subversion", "/p/web": "perforce" } });
    await vi.waitFor(() => expect(getFileDecoration("/p/web")?.suffix).toBeUndefined());
    expect(getFileDecoration("/p")?.suffix?.[0]?.text).toBe("main");
  });

  it("clears immediately when switched off during a pending read", async () => {
    dispose = installRootSync();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix).toBeDefined());
    const pending: Array<() => void> = [];
    ipc.branchInfo.mockImplementation(
      () => new Promise((resolve) => pending.push(() => resolve({ status: "ok", data: info("new", null) }))),
    );
    gitChanged();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    enable(false);
    const whilePending = getFileDecoration("/p")?.suffix;
    pending.forEach((done) => done());
    await settle();
    expect(whilePending).toBeUndefined();
    expect(getFileDecoration("/p")?.suffix).toBeUndefined();
    expect(ipc.branchInfo).toHaveBeenCalledTimes(4);
  });

  it("replaces a branch with the detached HEAD tag or short commit, and back", async () => {
    dispose = installRootSync();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix?.[0]?.text).toBe("main"));
    ipc.commitRefs.mockResolvedValueOnce({ status: "ok", data: { "6709906a1b2": ["HEAD", "tag: v1.46.0"] } });
    ipc.branchInfo.mockResolvedValueOnce({ status: "ok", data: info(null, null) });
    gitChanged();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix).toEqual([{ ...detached, text: "v1.46.0" }]));
    expect(ipc.commitRefs).toHaveBeenCalledWith("/p", ["6709906a1b2"]);
    expect(getFileDecoration("/p/lib")?.suffix?.[0]?.text).toBe("dev");
    // No tag at the commit, or a failed lookup: the short commit still shows.
    ipc.commitRefs.mockResolvedValueOnce({ status: "error", error: "boom" });
    ipc.branchInfo.mockResolvedValueOnce({ status: "ok", data: info(null, null) });
    gitChanged();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix).toEqual([detached]));
    ipc.branchInfo.mockResolvedValueOnce({ status: "ok", data: info("main", null) });
    gitChanged();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix?.[0]?.text).toBe("main"));
  });

  it("shows the separator and working-tree marker for a detached HEAD with sync details", async () => {
    useProject.setState({
      settings: { vcs: { git: { showBranchInProjectView: true, showSyncDetailsInProjectView: true } } },
    } as never);
    ipc.commitRefs.mockResolvedValue({ status: "ok", data: { "6709906a1b2": ["tag: v1.46.0"] } });
    ipc.branchInfo.mockImplementation(async (root: string) => ({
      status: "ok",
      data: root === "/p" ? info(null, null) : info("dev", null),
    }));
    useVcs.setState({ available: true, roots: ["/p", "/p/lib"], kinds: {}, status: [] });
    dispose = installRootSync();
    await vi.waitFor(() =>
      expect(getFileDecoration("/p")?.suffix).toEqual([
        { text: "v1.46.0", color: "var(--fg-muted)", label: "Detached HEAD at 6709906a1b2" },
        expect.objectContaining({ text: "/" }),
        expect.objectContaining({ text: "∅" }),
      ]),
    );
  });

  it("shows nothing and queries nothing while the setting is off", async () => {
    enable(false);
    dispose = installRootSync();
    gitChanged();
    await settle();
    expect(ipc.branchInfo).not.toHaveBeenCalled();
    expect(getFileDecoration("/p")?.suffix).toBeUndefined();
  });

  it("queries again after a change inside .git, such as a fetch, push or commit", async () => {
    enable(true);
    dispose = installRootSync();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix?.[0]?.text).toBe("main"));
    ipc.branchInfo.mockImplementation(async (root: string) => ({
      status: "ok",
      data: root === "/p" ? info("feature", "origin/feature") : info("dev", null),
    }));
    gitChanged();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix?.[0]?.text).toBe("feature"));
  });

  it("does not query git when only the status refreshes or worktree files change", async () => {
    enable(true);
    dispose = installRootSync();
    await vi.waitFor(() => expect(ipc.branchInfo).toHaveBeenCalledTimes(2));
    useVcs.setState((s) => ({ version: s.version + 1 }));
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: ["/p/a.txt"], removed: [] } as never);
    await settle();
    expect(ipc.branchInfo).toHaveBeenCalledTimes(2);
  });

  it("ignores the working tree: changed files add no marker and no re-render", async () => {
    enable(true);
    dispose = installRootSync();
    await vi.waitFor(() => expect(ipc.branchInfo).toHaveBeenCalledTimes(2));
    const file = (path: string, unstaged: string) =>
      ({ path, relPath: path, staged: null, unstaged, renamedFrom: null }) as never;
    useVcs.setState({
      status: [file("/p/a.ts", "modified"), file("/p/b.ts", "untracked"), file("/p/lib/c.ts", "added")],
    });
    await settle();
    expect(getFileDecoration("/p")?.suffix?.map((s) => s.text)).toEqual(["main"]);
    expect(getFileDecoration("/p/lib")?.suffix?.map((s) => s.text)).toEqual(["dev"]);
  });

  it("queries again when a HEAD moves or a fetch / pull / push finishes, without a .git event", async () => {
    enable(true);
    useVcs.setState({ heads: { "/p": { head: "main", headCommit: "a" } }, remoteBusy: null });
    dispose = installRootSync();
    await vi.waitFor(() => expect(ipc.branchInfo).toHaveBeenCalledTimes(2));
    useVcs.setState({ remoteBusy: "Fetching…" });
    await settle();
    expect(ipc.branchInfo).toHaveBeenCalledTimes(2);
    useVcs.setState({ remoteBusy: null });
    await vi.waitFor(() => expect(ipc.branchInfo).toHaveBeenCalledTimes(4));
    useVcs.setState({ heads: { "/p": { head: "main", headCommit: "a" } } });
    await settle();
    expect(ipc.branchInfo).toHaveBeenCalledTimes(4);
    useVcs.setState({ heads: { "/p": { head: "main", headCommit: "b" } } });
    await vi.waitFor(() => expect(ipc.branchInfo).toHaveBeenCalledTimes(6));
  });

  it("queries the repositories again when the set of roots changes", async () => {
    enable(true);
    dispose = installRootSync();
    await vi.waitFor(() => expect(ipc.branchInfo).toHaveBeenCalledTimes(2));
    useVcs.setState({ roots: ["/p", "/p/lib", "/p/web"] });
    await vi.waitFor(() => expect(ipc.branchInfo).toHaveBeenCalledWith("/p/web"));
  });

  it("clears the decorations when the setting is switched off", async () => {
    enable(true);
    dispose = installRootSync();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix).toBeDefined());
    enable(false);
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix).toBeUndefined());
  });

  it("skips a repository whose branch cannot be read", async () => {
    ipc.branchInfo.mockImplementation(async (root: string) =>
      root === "/p" ? { status: "error", error: "boom" } : { status: "ok", data: info("dev", null) },
    );
    enable(true);
    dispose = installRootSync();
    await vi.waitFor(() =>
      expect(getFileDecoration("/p/lib")?.suffix).toEqual([
        { text: "dev", color: COLORS.local, ...styleOf("local-branch") },
      ]),
    );
    expect(getFileDecoration("/p")?.suffix).toBeUndefined();
  });

  it("keeps a repository's previous branch when a later read fails", async () => {
    enable(true);
    dispose = installRootSync();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix?.[0]?.text).toBe("main"));
    ipc.branchInfo.mockImplementation(async (root: string) =>
      root === "/p" ? { status: "error", error: "index.lock" } : { status: "ok", data: info("dev", "origin/dev") },
    );
    gitChanged();
    await vi.waitFor(() => expect(getFileDecoration("/p/lib")?.suffix?.[0]?.color).toBe(COLORS.tracking));
    expect(getFileDecoration("/p")?.suffix?.[0]?.text).toBe("main");
  });

  it("runs one query round at a time and coalesces Git changes made meanwhile", async () => {
    const pending: Array<() => void> = [];
    ipc.branchInfo.mockImplementation(
      (root: string) =>
        new Promise((resolve) =>
          pending.push(() => resolve({ status: "ok", data: info(root === "/p" ? "main" : "dev", null) })),
        ),
    );
    enable(true);
    dispose = installRootSync();
    expect(ipc.branchInfo).toHaveBeenCalledTimes(2);
    gitChanged();
    await settle();
    gitChanged();
    await settle();
    expect(ipc.branchInfo).toHaveBeenCalledTimes(2);
    pending.splice(0).forEach((done) => done());
    await vi.waitFor(() => expect(ipc.branchInfo).toHaveBeenCalledTimes(4));
    pending.splice(0).forEach((done) => done());
    await vi.waitFor(() =>
      expect(getFileDecoration("/p")?.suffix).toEqual([
        { text: "main", color: COLORS.withoutRemote, ...styleOf("master-without-remote") },
      ]),
    );
    await settle();
    expect(ipc.branchInfo).toHaveBeenCalledTimes(4);
  });

  it("does not publish results that arrive after disposal", async () => {
    const pending: Array<() => void> = [];
    ipc.branchInfo.mockImplementation(
      () => new Promise((resolve) => pending.push(() => resolve({ status: "ok", data: info("main", null) }))),
    );
    enable(true);
    dispose = installRootSync();
    dispose();
    expect(pending).toHaveLength(2);
    pending.forEach((done) => done());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getFileDecoration("/p")?.suffix).toBeUndefined();
  });

  it("clears the decorations when the project has no repositories any more", async () => {
    enable(true);
    dispose = installRootSync();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix).toBeDefined());
    useVcs.setState({ available: false, roots: [] });
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix).toBeUndefined());
  });
});

describe("rootSyncSuffix", () => {
  it("labels the separator with the upstream when nothing is ahead, behind or unfetched", () => {
    const suffix = rootSyncSuffix(info("main", "origin/main"));
    expect(suffix?.map((s) => s.text)).toEqual(["main", "/", "∅"]);
    expect(suffix?.[1]?.label).toBe("Up to date with origin/main");
    expect(suffix?.[2]?.label).toBe("No local changes");
  });

  it("shows the fetch mark without a count when the upstream has unfetched changes", () => {
    const suffix = rootSyncSuffix(info("dev", "origin/dev"), 0, true);
    expect(suffix?.[1]).toMatchObject({
      text: "",
      icon: "vcs-incoming",
      label: "Remote changes available to fetch",
      color: "var(--git-branch-changed, var(--accent))",
    });
    expect(suffix?.[2]?.label).toBeUndefined();
  });

  it("shows the incoming count before the working-tree marker", () => {
    const suffix = rootSyncSuffix(info("main", "origin/main", 0, 2), 4);
    expect(suffix?.map((s) => s.text)).toEqual(["main", "2", "/", "4 Δ"]);
    expect(suffix?.[1]?.label).toBe("2 incoming commits");
    expect(suffix?.[3]).toEqual({ text: "4 Δ", label: "4 changed files", color: "var(--vcs-modified)" });
  });

  it("keeps the branch colours from the scheme for tracking and local branches", () => {
    expect(rootSyncSuffix(info("dev", "origin/dev"))?.[0]?.color).toBe(COLORS.tracking);
    expect(rootSyncSuffix(info("master", null))?.[0]?.color).toBe(COLORS.withoutRemote);
  });

  it("shows the tag or short commit, separator and working-tree marker for a detached HEAD", () => {
    const suffix = rootSyncSuffix(info(null, null, 0, 0, { detachedTag: "v1.46.0" }), 2);
    expect(suffix?.map((s) => s.text)).toEqual(["v1.46.0", "/", "2 Δ"]);
    expect(suffix?.[0]).toMatchObject({ color: "var(--fg-muted)", label: "Detached HEAD at 6709906a1b2" });
    expect(rootSyncSuffix(info(null, null))?.map((s) => s.text)).toEqual(["6709906", "/", "∅"]);
  });
});

describe("detailed Project view suffix", () => {
  const both = (on: boolean, includeUntrackedInProjectView = true) =>
    useProject.setState({
      settings: {
        vcs: {
          git: { showBranchInProjectView: true, showSyncDetailsInProjectView: on, includeUntrackedInProjectView },
        },
      },
    } as never);
  const file = (path: string, unstaged: string) =>
    ({ path, relPath: path, staged: null, unstaged, renamedFrom: null }) as never;
  let dispose: () => void;

  beforeEach(() => {
    ipc.branchInfo.mockReset().mockImplementation(async (root: string) => ({
      status: "ok",
      data: root === "/p" ? info("main", "origin/main", 1, 0) : info("dev", null),
    }));
    ipc.commitRefs.mockReset().mockResolvedValue({ status: "ok", data: {} });
    useVcs.setState({ available: true, roots: ["/p", "/p/lib"], kinds: {}, status: [] });
  });

  afterEach(() => {
    dispose?.();
    useProject.setState({ settings: null });
  });

  it("is off by default and keeps the branch-only suffix", async () => {
    dispose = installRootSync();
    await vi.waitFor(() =>
      expect(getFileDecoration("/p")?.suffix).toEqual([
        { text: "main", color: COLORS.withRemote, ...styleOf("master-with-remote") },
      ]),
    );
  });

  it("adds outgoing counts, the separator and the working-tree marker when enabled", async () => {
    both(true);
    dispose = installRootSync();
    await vi.waitFor(() =>
      expect(getFileDecoration("/p")?.suffix).toEqual([
        { text: "main", color: COLORS.withRemote, ...styleOf("master-with-remote") },
        {
          text: "1",
          icon: "vcs-outgoing",
          label: "1 outgoing commits",
          color: "var(--git-branch-changed, var(--accent))",
          ...styleOf("branch-changed"),
        },
        {
          text: "/",
          color: "var(--git-head-tags, var(--accent))",
          ...styleOf("head-tags"),
        },
        {
          text: "∅",
          label: "No local changes",
          color: "var(--git-head-tags, var(--accent))",
          ...styleOf("head-tags"),
        },
      ]),
    );
    expect(getFileDecoration("/p/lib")?.suffix?.map((s) => s.text)).toEqual(["dev", "/", "∅"]);
  });

  it("follows the working tree status without querying git again", async () => {
    both(true);
    dispose = installRootSync();
    await vi.waitFor(() => expect(ipc.branchInfo).toHaveBeenCalledTimes(2));
    useVcs.setState({
      status: [
        file("/p/a.ts", "modified"),
        file("/p/b.ts", "untracked"),
        file("/p/lib/c.ts", "added"),
        file("/p/d.log", "ignored"),
      ],
    });
    await vi.waitFor(() =>
      expect(getFileDecoration("/p")?.suffix?.at(-1)).toEqual({
        text: "2 Δ",
        label: "2 changed files",
        color: "var(--vcs-modified)",
      }),
    );
    expect(getFileDecoration("/p/lib")?.suffix?.at(-1)?.text).toBe("1 Δ");
    useVcs.setState({ status: [] });
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix?.at(-1)?.text).toBe("∅"));
    expect(ipc.branchInfo).toHaveBeenCalledTimes(2);
  });

  it("does not count nested non-Git changes against a parent Git root", async () => {
    both(true);
    const nested = [file("/p/svn/a.ts", "modified"), file("/p/lib/p4/b.ts", "added")];
    useVcs.setState({
      roots: ["/p", "/p/lib", "/p/svn", "/p/lib/p4"],
      kinds: { "/p/svn": "subversion", "/p/lib/p4": "perforce" },
      status: nested,
    });
    dispose = installRootSync();
    const marker = (path: string) => getFileDecoration(path)?.suffix?.at(-1)?.text;
    await vi.waitFor(() => expect(marker("/p")).toBeDefined());
    expect([marker("/p"), marker("/p/lib")]).toEqual(["∅", "∅"]);
    useVcs.setState({ status: [...nested, file("/p/lib/main.ts", "modified")] });
    expect([marker("/p"), marker("/p/lib")]).toEqual(["∅", "1 Δ"]);
    expect(ipc.branchInfo.mock.calls).toEqual([["/p"], ["/p/lib"]]);
  });

  it("shows incoming commits and the fetch mark", async () => {
    const tip = { tracking: { remote: "origin", branch: "dev" }, commit: "abc" };
    ipc.branchInfo.mockImplementation(async (root: string) => ({
      status: "ok",
      data: root === "/p" ? info("main", "origin/main", 0, 2) : { ...info("dev", "origin/dev"), trackedTip: tip },
    }));
    useVcs.setState({
      unfetched: new Map([["/p/lib", new Map([["dev", { branch: "dev", trackedTip: tip, advertisedCommit: "def" }]])]]),
    });
    both(true);
    dispose = installRootSync();
    await vi.waitFor(() => {
      const p = getFileDecoration("/p")?.suffix;
      expect(p?.[1]).toMatchObject({ text: "2", icon: "vcs-incoming", label: "2 incoming commits" });
      expect(p?.[2]).toMatchObject({ text: "/" });
      expect(p?.[2]?.label).toBeUndefined();
      const lib = getFileDecoration("/p/lib")?.suffix;
      expect(lib?.[1]).toMatchObject({ text: "", icon: "vcs-incoming", label: "Remote changes available to fetch" });
    });
  });

  it("returns to the branch-only suffix when the second setting is turned off", async () => {
    both(true);
    dispose = installRootSync();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix?.length).toBeGreaterThan(1));
    both(false);
    await vi.waitFor(() =>
      expect(getFileDecoration("/p")?.suffix).toEqual([
        { text: "main", color: COLORS.withRemote, ...styleOf("master-with-remote") },
      ]),
    );
  });

  it("leaves untracked files out when switched off, while the Commit window keeps them", async () => {
    both(true, false);
    const untracked = Array.from({ length: 50 }, (_, i) => file(`/p/new-${i}.txt`, "untracked"));
    useVcs.setState({
      status: [
        ...untracked,
        file("/p/a.ts", "modified"),
        file("/p/b.ts", "modified"),
        file("/p/lib/new.ts", "untracked"),
      ],
    });
    dispose = installRootSync();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix?.at(-1)).toMatchObject({ text: "2 Δ" }));
    expect(getFileDecoration("/p")?.suffix?.at(-1)).toMatchObject({ label: "2 changed files" });
    await vi.waitFor(() => expect(getFileDecoration("/p/lib")?.suffix?.at(-1)?.text).toBe("∅"));
    expect(useVcs.getState().status.filter((f) => f.unstaged === "untracked")).toHaveLength(51);
  });

  it("counts staged additions and files removed from the index but still on disk when switched off", async () => {
    both(true, false);
    useVcs.setState({
      status: [
        { path: "/p/added.ts", relPath: "added.ts", staged: "added", unstaged: null, renamedFrom: null },
        { path: "/p/removed.ts", relPath: "removed.ts", staged: "deleted", unstaged: "untracked", renamedFrom: null },
        file("/p/new.ts", "untracked"),
      ] as never,
    });
    dispose = installRootSync();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix?.at(-1)?.text).toBe("2 Δ"));
  });

  it("refreshes immediately when the untracked count setting is switched off and back on", async () => {
    both(true, true);
    useVcs.setState({
      status: [
        file("/p/a.ts", "modified"),
        file("/p/b.ts", "modified"),
        file("/p/u1.ts", "untracked"),
        file("/p/u2.ts", "untracked"),
        file("/p/lib/new.ts", "untracked"),
      ],
    });
    dispose = installRootSync();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix?.at(-1)?.text).toBe("4 Δ"));
    expect(getFileDecoration("/p/lib")?.suffix?.at(-1)?.text).toBe("1 Δ");
    both(true, false);
    await vi.waitFor(() => {
      expect(getFileDecoration("/p")?.suffix?.at(-1)?.text).toBe("2 Δ");
      expect(getFileDecoration("/p/lib")?.suffix?.at(-1)?.text).toBe("∅");
    });
    both(true, true);
    await vi.waitFor(() => {
      expect(getFileDecoration("/p")?.suffix?.at(-1)?.text).toBe("4 Δ");
      expect(getFileDecoration("/p/lib")?.suffix?.at(-1)?.text).toBe("1 Δ");
    });
    expect(ipc.branchInfo).toHaveBeenCalledTimes(2);
  });
});

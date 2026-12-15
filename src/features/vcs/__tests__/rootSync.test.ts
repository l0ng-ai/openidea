import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BranchInfo, ChangeKind, FileStatus } from "@/bindings";

const ipc = vi.hoisted(() => ({ branchInfo: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, vcsBranchInfo: ipc.branchInfo } };
});

import { emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { getFileDecoration } from "@/workbench/contributions";
import { installRootSync, rootBranchSuffix } from "../rootSync";
import { useVcs } from "../store";

const info = (head: string | null, upstream: string | null, ahead = 0, behind = 0): BranchInfo => ({
  head,
  headCommit: "c1",
  upstream,
  ahead,
  behind,
  operation: null,
});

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

  it("shows nothing for a detached HEAD", () => {
    expect(rootBranchSuffix(info(null, null))).toBeNull();
  });
});

describe("installRootSync", () => {
  const enable = (on: boolean, details = false) =>
    useProject.setState({
      settings: { vcs: { git: { showBranchInProjectView: on, showSyncInProjectView: details } } },
    } as never);
  const file = (path: string, unstaged: ChangeKind): FileStatus => ({
    path,
    relPath: path,
    staged: null,
    unstaged,
    renamedFrom: null,
  });
  const gitChanged = () => emitLocalIdeEvent({ type: "vcsChanged", root: "/p" });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 400));
  let dispose: () => void;

  beforeEach(() => {
    ipc.branchInfo.mockReset().mockImplementation(async (root: string) => ({
      status: "ok",
      data: root === "/p" ? info("main", "origin/main", 1, 0) : info("dev", null),
    }));
    useVcs.setState({ available: true, roots: ["/p", "/p/lib"], kinds: {}, status: [], unfetched: new Map() });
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

  it("shows nothing for a single-repository project, even with the setting on", async () => {
    enable(true);
    useVcs.setState({ roots: ["/p"] });
    dispose = installRootSync();
    gitChanged();
    await settle();
    expect(ipc.branchInfo).not.toHaveBeenCalled();
    expect(getFileDecoration("/p")?.suffix).toBeUndefined();
  });

  it("counts and decorates only Git roots in mixed projects", async () => {
    useVcs.setState({ kinds: { "/p/lib": "subversion" } });
    dispose = installRootSync();
    await settle();
    expect(ipc.branchInfo).not.toHaveBeenCalled();
    useVcs.setState({ roots: ["/p", "/p/lib", "/p/web"] });
    await vi.waitFor(() => expect(getFileDecoration("/p/web")?.suffix?.[0]?.text).toBe("dev"));
    expect(ipc.branchInfo.mock.calls).toEqual([["/p"], ["/p/web"]]);
    expect(getFileDecoration("/p/lib")?.suffix).toBeUndefined();
    useVcs.setState({ kinds: { "/p/lib": "subversion", "/p/web": "perforce" } });
    expect(getFileDecoration("/p")?.suffix).toBeUndefined();
    expect(getFileDecoration("/p/web")?.suffix).toBeUndefined();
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

  it("removes a branch when a detached HEAD replaces it", async () => {
    dispose = installRootSync();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix).toBeDefined());
    ipc.branchInfo.mockResolvedValueOnce({ status: "ok", data: info(null, null) });
    gitChanged();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix).toBeUndefined());
    expect(getFileDecoration("/p/lib")?.suffix?.[0]?.text).toBe("dev");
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
    useVcs.setState({
      status: [file("/p/a.ts", "modified"), file("/p/b.ts", "untracked"), file("/p/lib/c.ts", "added")],
    });
    await settle();
    expect(getFileDecoration("/p")?.suffix?.map((s) => s.text)).toEqual(["main"]);
    expect(getFileDecoration("/p/lib")?.suffix?.map((s) => s.text)).toEqual(["dev"]);
  });

  it("toggles sync details from cached branches and counts changes in the innermost root without Git calls", async () => {
    useVcs.setState({ roots: ["/p", "/p/lib", "/p/svn"], kinds: { "/p/svn": "subversion" } });
    dispose = installRootSync();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix).toHaveLength(1));
    enable(true, true);
    expect(getFileDecoration("/p")?.suffix?.slice(1)).toEqual([
      {
        icon: "vcs-outgoing",
        text: "1",
        label: "1 outgoing commits",
        color: "var(--git-branch-changed, var(--accent))",
        ...styleOf("branch-changed"),
      },
      { text: "/", color: "var(--git-head-tags, var(--fg-muted))", ...styleOf("head-tags") },
      { text: "∅", label: "No local changes", color: "var(--git-head-tags, var(--fg-muted))", ...styleOf("head-tags") },
    ]);
    useVcs.setState({
      status: [
        file("/p/a.ts", "modified"),
        file("/p/b.ts", "untracked"),
        file("/p/out.js", "ignored"),
        file("/p/lib/c.ts", "modified"),
        file("/p/svn/d.ts", "added"),
      ],
    });
    expect(getFileDecoration("/p")?.suffix?.at(-1)).toMatchObject({
      text: "2 Δ",
      label: "2 changed files",
      ...styleOf("branch-changed"),
    });
    expect(getFileDecoration("/p/lib")?.suffix?.map((s) => s.text)).toEqual(["dev", "/", "1 Δ"]);
    expect(getFileDecoration("/p/lib")?.suffix?.[1]?.label).toBeUndefined();
    expect(getFileDecoration("/p/svn")).toBeUndefined();
    useVcs.setState({ status: [] });
    expect(getFileDecoration("/p")?.suffix?.at(-1)?.text).toBe("∅");
    enable(true);
    expect(getFileDecoration("/p")?.suffix?.map((s) => s.text)).toEqual(["main"]);
    enable(false, true);
    expect(getFileDecoration("/p")?.suffix).toBeUndefined();
    expect(ipc.branchInfo).toHaveBeenCalledTimes(2);
  });

  it("distinguishes known incoming counts, pending fetches and an up-to-date upstream", async () => {
    const trackedTip = { commit: "a", tracking: { remote: "origin", branch: "dev" } };
    ipc.branchInfo.mockResolvedValueOnce({ status: "ok", data: info("main", "origin/main", 2, 3) });
    ipc.branchInfo.mockResolvedValueOnce({ status: "ok", data: { ...info("dev", "origin/dev"), trackedTip } });
    enable(true, true);
    dispose = installRootSync();
    await vi.waitFor(() => expect(getFileDecoration("/p")?.suffix).toHaveLength(5));
    expect(getFileDecoration("/p")?.suffix?.[2]).toMatchObject({
      icon: "vcs-incoming",
      text: "3",
      label: "3 incoming commits",
    });
    const details = () => getFileDecoration("/p/lib")?.suffix?.[1];
    expect(details()).toMatchObject({ text: "/", label: "Up to date with origin/dev" });
    const pending = { branch: "dev", trackedTip, advertisedCommit: "b" };
    useVcs.setState({ unfetched: new Map([["/p/lib", new Map([["dev", pending]])]]) });
    expect(details()).toMatchObject({ icon: "vcs-incoming", text: "", label: "Remote changes available to fetch" });
    useVcs.setState({ unfetched: new Map() });
    expect(details()).toMatchObject({ text: "/", label: "Up to date with origin/dev" });
    expect(ipc.branchInfo).toHaveBeenCalledTimes(2);
  });

  it("uses the push destination for outgoing counts and never adds details to a detached HEAD", async () => {
    const outgoing = { remote: "fork", branch: "main", reference: "refs/remotes/fork/main", count: 4 };
    ipc.branchInfo.mockResolvedValueOnce({ status: "ok", data: { ...info("main", "origin/main", 1), outgoing } });
    ipc.branchInfo.mockResolvedValueOnce({ status: "ok", data: info(null, null) });
    enable(true, true);
    dispose = installRootSync();
    await vi.waitFor(() =>
      expect(getFileDecoration("/p")?.suffix?.[1]).toMatchObject({ text: "4", icon: "vcs-outgoing" }),
    );
    expect(getFileDecoration("/p/lib")?.suffix).toBeUndefined();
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

import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsBranchInfo: (repo: string | null) =>
        Promise.resolve({
          status: "ok",
          data: {
            head: repo === "/p/app" ? "main" : "?",
            headCommit: "1",
            upstream: null,
            ahead: 0,
            behind: 0,
            operation: null,
          },
        }),
    },
  };
});

const opened = vi.hoisted(() => vi.fn());
vi.mock("../gitMenuDialogs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gitMenuDialogs")>()),
  showPullDialog: (repo: string | null) => opened("pull", repo),
  showMergeDialog: (repo: string | null) => opened("merge", repo),
  showRebaseDialog: (repo: string | null) => opened("rebase", repo),
}));
vi.mock("../NewWorktreeDialog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../NewWorktreeDialog")>()),
  showNewWorktree: (options: { repo?: string | null }) => opened("worktree", options.repo),
}));
vi.mock("../svn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../svn")>()),
  svnCleanup: (repo: string | null) => opened("cleanup", repo),
}));
vi.mock("../dialogs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dialogs")>()),
  // The dialog's element, to read the repository it opens on.
  openDialog: (render: (close: () => void) => { props: { repo: string | null } }) =>
    opened("unstash", render(() => {}).props.repo),
}));

import { getAction } from "@/platform/actions";
import { registerVcsActions } from "../actions";
import { useBranchInfo } from "../branchQueries";
import { useVcs } from "../store";

let dispose: () => void;

/** A Git repository and a Subversion working copy, the working copy selected. */
beforeEach(() => {
  dispose = registerVcsActions();
  useVcs.setState({
    root: "/p",
    roots: ["/p/wc", "/p/app"],
    kinds: { "/p/wc": "subversion", "/p/app": "git" },
    repo: "/p/wc",
  });
  opened.mockClear();
});

afterEach(() => {
  dispose();
  useVcs.setState({ roots: [], kinds: {}, repo: null });
});

const run = (id: string) => getAction(id)!.run({ arg: undefined } as never);

describe("Git's dialogs in a project whose selected root is a working copy (Review N7)", () => {
  it("open on the Git repository, as their pickers list Git repositories only", async () => {
    // One after another, in this order.
    // oxlint-disable-next-line no-await-in-loop -- the calls are compared in order
    for (const id of ["vcs.pull", "vcs.merge", "vcs.rebase", "vcs.newWorktree", "vcs.unstash"]) await run(id);
    expect(opened.mock.calls).toEqual([
      ["pull", "/p/app"],
      ["merge", "/p/app"],
      ["rebase", "/p/app"],
      ["worktree", "/p/app"],
      ["unstash", "/p/app"],
    ]);
  });

  it("leave Subversion's on the working copy, also with the Git repository selected", async () => {
    useVcs.setState({ repo: "/p/app" });
    await run("svn.cleanup");
    await waitFor(() => expect(opened.mock.calls).toEqual([["cleanup", "/p/wc"]]));
  });
});

describe("the branch a Git dialog shows while a working copy is selected (Review #2)", () => {
  it("is the Git repository's, not the working copy's line", async () => {
    useVcs.setState({
      branch: { head: "trunk", headCommit: "7", upstream: null, ahead: 0, behind: 0, operation: null },
    });
    const { result } = renderHook(() => useBranchInfo("/p/app"));
    expect(result.current?.head).not.toBe("trunk");
    await waitFor(() => expect(result.current?.head).toBe("main"));
  });
});

describe("the Subversion submenu of a file's menu (Review #3 Medium 12)", () => {
  it("cleans up and relocates the file's own working copy, not the selected or edited one", async () => {
    const { gitMenuItems } = await import("@/workbench/contributions");
    const { setContext } = await import("@/platform/context");
    setContext("vcsKind", "subversion");
    useVcs.setState({
      roots: ["/p/wc", "/p/wc2"],
      kinds: { "/p/wc": "subversion", "/p/wc2": "subversion" },
      repo: "/p/wc",
    });
    const items = gitMenuItems({ paths: ["/p/wc2/a.txt"], file: true });
    const row = (id: string) => items.find((i) => i.kind === "action" && i.action === id) as { arg?: unknown };
    expect(row("svn.cleanup").arg).toBe("/p/wc2/a.txt");
    expect(row("svn.relocate").arg).toBe("/p/wc2/a.txt");
    await getAction("svn.cleanup")!.run({ arg: row("svn.cleanup").arg } as never);
    expect(opened.mock.calls).toEqual([["cleanup", "/p/wc2"]]);
    setContext("vcsKind", undefined);
  });
});

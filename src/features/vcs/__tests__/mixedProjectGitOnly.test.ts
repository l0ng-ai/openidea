import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pushTarget = vi.hoisted(() => vi.fn());
const dialog = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: { ...real.commands, vcsDefaultPushTarget: pushTarget.mockResolvedValue({ status: "ok", data: null }) },
  };
});
vi.mock("../remoteUi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../remoteUi")>()),
  showPushDialog: dialog,
}));

import type { FileStatus } from "@/bindings";
import { useProject } from "@/platform/project";
import { pushAfterCommit } from "../commitUi";
import { incomingRoots } from "../incoming";
import { gitRepos } from "../ops";
import { pushDialogRoots } from "../remoteUi";
import { planCommit } from "../changes";
import { bulkStagePaths, commitsAll, inclusionChecks, stashableRoots, statusForCommit } from "../staging";
import { useVcs } from "../store";

const file = (path: string, more: Partial<FileStatus> = {}): FileStatus => ({
  path,
  relPath: path.split("/").pop()!,
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
  ...more,
});
const gitFile = "/p/app/src/main.ts";
const otherGitFile = "/p/lib/lib.ts";
const svnFile = "/p/wc/notes.txt";

/** Two Git repositories and a Subversion working copy (Review #2). */
beforeEach(() => {
  pushTarget.mockClear();
  dialog.mockClear();
  useVcs.setState({
    root: "/p",
    roots: ["/p/app", "/p/lib", "/p/wc"],
    kinds: { "/p/app": "git", "/p/lib": "git", "/p/wc": "subversion" },
    repo: "/p/wc",
    unavailableRoots: [],
  });
});

afterEach(() => {
  useVcs.setState({ roots: [], kinds: {}, repo: null, status: [] });
  useProject.setState({ settings: null });
});

describe("Git's index and remote operations in a project with a Subversion working copy", () => {
  it("Stage All and Stage All Tracked leave the working copy's files alone (P0 4)", () => {
    const status = [file(gitFile), file(svnFile), file("/p/wc/new.txt", { unstaged: "untracked" })];
    expect(bulkStagePaths(status, true)).toEqual([gitFile]);
    expect(bulkStagePaths(status, false)).toEqual([gitFile]);
    expect(bulkStagePaths([file(svnFile)], true)).toEqual([]);
  });

  it("commits only the working copy's chosen file with the staging area on and nothing staged (Review #3 High 5)", () => {
    const status = [file(gitFile), file(svnFile)];
    const lists = { active: "default", lists: [{ id: "default", name: "Changes" }], files: {} };
    const svnOnly = new Map([[svnFile, "all" as const]]);
    const inclusion = inclusionChecks(status, "/p", lists as never, svnOnly, true, true);
    expect([inclusion.get(gitFile), inclusion.get(svnFile)]).toEqual(["none", "all"]);
    expect(commitsAll(status, "/p", lists as never, svnOnly, true)).toBe(false);
    // Nothing chosen in the working copy: Git's Commit All as before.
    const nothing = new Map([[svnFile, "none" as const]]);
    expect(inclusionChecks(status, "/p", lists as never, nothing, true, true).get(gitFile)).toBe("all");
    expect(commitsAll(status, "/p", lists as never, nothing, true)).toBe(true);
    // A Git file's checkbox state from before the staging area does not override the index.
    const stale = new Map([
      [gitFile, "all" as const],
      [svnFile, "all" as const],
    ]);
    expect(inclusionChecks(status, "/p", lists as never, stale, true, true).get(gitFile)).toBe("none");
  });

  it("leaves unstaged Git edits out when a working-copy file is included by default (PR review)", () => {
    // No checkbox overrides at all, the default settings: the working copy's edit is included by
    // default, so it is a choice and Git commits only what is staged (nothing).
    const status = [file(gitFile), file(svnFile)];
    const lists = { active: "default", lists: [{ id: "default", name: "Changes" }], files: {} };
    const none = new Map<string, "all" | "none">();
    const inclusion = inclusionChecks(status, "/p", lists as never, none, true, true, true);
    const plan = planCommit(status, inclusion, true);
    expect(plan.included.map((f) => f.path)).toEqual([svnFile]);
    expect(plan.stage).toEqual([svnFile]);
    expect(commitsAll(status, "/p", lists as never, none, true)).toBe(false);
    // Not included by default: nothing is chosen in the working copy, Git's Commit All as before.
    const off = inclusionChecks(status, "/p", lists as never, none, true, true, false);
    expect(planCommit(status, off, false).included.map((f) => f.path)).toEqual([gitFile]);
  });

  it("leaves unstaged Git edits out when an unversioned working-copy file is checked (PR review)", () => {
    const fresh = "/p/wc/new.txt";
    const status = [file(gitFile), file(fresh, { staged: null, unstaged: "untracked" })];
    const lists = { active: "default", lists: [{ id: "default", name: "Changes" }], files: {} };
    const checked = new Map<string, "all" | "none">([[fresh, "all"]]);
    const inclusion = inclusionChecks(status, "/p", lists as never, checked, true, true, true);
    const plan = planCommit(status, inclusion, true);
    expect(plan.included.map((f) => f.path)).toEqual([fresh]);
    expect(commitsAll(status, "/p", lists as never, checked, true)).toBe(false);
  });

  it("stashes Git repositories only (P1 8)", () => {
    expect(stashableRoots([file(gitFile), file(svnFile)], useVcs.getState().roots)).toEqual(["/p/app"]);
  });

  it("keeps checked working-copy files when two Git repositories have staged files (P0 6)", () => {
    const status = [
      file(gitFile, { staged: "modified", unstaged: null }),
      file(otherGitFile, { staged: "modified", unstaged: null }),
      file(svnFile),
    ];
    const scope = new Set(["/p/app", "/p/lib"]);
    expect(statusForCommit(status, useVcs.getState().roots, scope, new Set()).map((f) => f.path)).toEqual([
      gitFile,
      otherGitFile,
      svnFile,
    ]);
    // An unchecked Git repository still leaves the commit.
    expect(statusForCommit(status, useVcs.getState().roots, scope, new Set(["/p/lib"])).map((f) => f.path)).toEqual([
      gitFile,
      svnFile,
    ]);
  });

  it("fetches, pushes and checks incoming commits in Git repositories only (P1 8)", async () => {
    expect(gitRepos()).toEqual(["/p/app", "/p/lib"]);
    expect(pushDialogRoots(undefined, undefined, useVcs.getState())).toEqual(["/p/app", "/p/lib"]);
    expect(pushDialogRoots(["/p/wc", "/p/app"], undefined, useVcs.getState())).toEqual(["/p/app"]);
    expect(incomingRoots(useVcs.getState())).toEqual(["/p/app", "/p/lib"]);
    // Commit and Push of a working copy alone: its commit is on the server already.
    await pushAfterCommit([{ repo: "/p/wc", id: "7" }]);
    expect(pushTarget).not.toHaveBeenCalled();
    expect(dialog).not.toHaveBeenCalled();
    // A mixed commit pushes the Git repository's commit only.
    await pushAfterCommit([
      { repo: "/p/wc", id: "8" },
      { repo: "/p/app", id: "abc" },
    ]);
    // The Push dialog (shown by default) or the push targets: the Git repository alone.
    const asked = [
      ...dialog.mock.calls.flatMap((c) => (c[0] as { selected: string[] }).selected),
      ...pushTarget.mock.calls.map((c) => c[0] as string),
    ];
    expect(asked).toEqual(["/p/app"]);
  });
});

import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Selecting a repository loads its status and branches over IPC; here it only selects.
const selected = vi.hoisted(() => [] as string[]);
vi.mock("../store", async (importOriginal) => {
  const real = await importOriginal<typeof import("../store")>();
  return {
    ...real,
    focusRepo: async (root: string) => {
      selected.push(`focus:${root}`);
      real.useVcs.setState({ repo: root });
    },
    selectRepo: async (root: string) => {
      selected.push(`select:${root}`);
      real.useVcs.setState({ repo: root });
    },
  };
});
// The Rollback dialog: which files it was opened for.
const rollbackDialog = vi.hoisted(() => vi.fn());
vi.mock("../changeOps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../changeOps")>()),
  showRollbackDialog: (files: { path: string }[]) => rollbackDialog(files.map((f) => f.path)),
}));
import type { Commit, FileStatus } from "@/bindings";
import { getAction, isActionEnabled, isActionVisible, registerAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { resolveMenuItems } from "@/ui/Menu";
import { gitMenuItems, vcsMenuLabel } from "@/workbench/contributions";
import { currentChangeTree, registerVcsActions } from "../actions";
import type { ChangeNode } from "../changes";
import { commitTargetsGit, currentPlan, installDraftRevision, useCommitTargetsGit } from "../commitSelection";
import { buildChangeTree } from "../changes";
import { useProject } from "@/platform/project";
import { CommitToolWindow, nodeMenu, useIncludedFiles } from "../CommitView";
import { stashTabs } from "../gitTabs";
import { toggleBlock } from "../hunkInclusion";
import { useChangelists } from "../changelists";
import { useCommit } from "../commitStore";
import { registerHistoryActions } from "../historyActions";
import { commitMenu } from "../log/commitMenu";
import { hasIndex, ROLLBACK_UNSTAGED, rollbackOfSelection, stagingAreaOn } from "../staging";
import { useVcs } from "../store";
import { installVcsArgContext } from "../vcsArgContext";

const file = (path: string): FileStatus => ({
  path,
  relPath: path.split("/").pop()!,
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
});
const gitFile = "/p/app/src/main.ts";
const svnFile = "/p/wc/notes.txt";

let off: Array<() => void> = [];

/** A project with a Git repository and a Subversion working copy, the Subversion one selected. */
beforeEach(() => {
  off = [registerVcsActions(), registerHistoryActions(), installVcsArgContext()];
  useVcs.setState({
    available: true,
    root: "/p",
    roots: ["/p/app", "/p/wc"],
    kinds: { "/p/app": "git", "/p/wc": "subversion" },
    repo: "/p/wc",
    status: [file(gitFile), file(svnFile)],
  });
  setContext("vcsAvailable", true);
  setContext("vcsKind", "subversion");
  setContext("vcsAnyGit", true);
});

afterEach(() => {
  off.reverse().forEach((dispose) => dispose());
  setContext("vcsKind", "git");
  useVcs.setState({ roots: [], kinds: {}, repo: null, status: [] });
  useCommit.setState({ checks: new Map(), amend: false });
});

const labels = (paths: string[]) =>
  resolveMenuItems(gitMenuItems({ paths, file: true, ignore: true }))
    .filter((item) => item.kind === "item")
    .map((item) => item.label);

describe("a project with Git and Subversion roots", () => {
  it("includes the changes anew when Include changes in the commit by default changes", () => {
    const settings = (includeChangesByDefault: boolean) =>
      ({ vcs: { git: { stagingArea: true }, commit: { nonModal: true, includeChangesByDefault } } }) as never;
    useProject.setState({ settings: settings(true) });
    try {
      const included = renderHook(() => useIncludedFiles().map((f) => f.path));
      const git = renderHook(() => useCommitTargetsGit());
      // The working copy's file is included by default: a choice, so Git commits what is staged.
      expect(included.result.current).toEqual([svnFile]);
      expect(git.result.current).toBe(false);
      act(() => useProject.setState({ settings: settings(false) }));
      // Nothing chosen in the working copy: Git's Commit All.
      expect(included.result.current).toEqual([gitFile]);
      expect(git.result.current).toBe(true);
      act(() => useProject.setState({ settings: settings(true) }));
      expect(included.result.current).toEqual([svnFile]);
      expect(git.result.current).toBe(false);
    } finally {
      useProject.setState({ settings: null });
    }
  });

  it("follows the changelist chosen in the Commit dialog", () => {
    const lists = useChangelists.getState().state;
    useChangelists.setState({
      state: {
        lists: [
          { id: "git", name: "Git", comment: "" },
          { id: "svn", name: "Subversion", comment: "" },
        ],
        active: "git",
        files: { "app/src/main.ts": "git", "wc/notes.txt": "svn" },
      },
    });
    try {
      useCommit.setState({ dialogList: "git" });
      const git = renderHook(() => useCommitTargetsGit());
      expect(git.result.current).toBe(true);
      act(() => useCommit.setState({ dialogList: "svn" }));
      expect(git.result.current).toBe(false);
      act(() => useCommit.setState({ dialogList: "git" }));
      expect(git.result.current).toBe(true);
    } finally {
      useCommit.setState({ dialogList: null });
      useChangelists.setState({ state: lists });
    }
  });

  it("follows the staged repositories checked again, or no longer grouped", () => {
    const staged = (path: string): FileStatus => ({ ...file(path), staged: "modified", unstaged: null });
    useProject.setState({
      settings: {
        vcs: { git: { stagingArea: true }, commit: { nonModal: true, includeChangesByDefault: false } },
      } as never,
    });
    useVcs.setState({
      roots: ["/p/app", "/p/lib", "/p/wc"],
      kinds: { "/p/app": "git", "/p/lib": "git", "/p/wc": "subversion" },
      status: [staged(gitFile), staged("/p/lib/util.ts"), file(svnFile)],
    });
    const both = new Set(["/p/app", "/p/lib"]);
    const grouped = useCommit.getState().groupByRepo;
    useCommit.setState({ groupByRepo: true, excludedStagedRepos: both, checks: new Map([[svnFile, "all" as const]]) });
    try {
      const git = renderHook(() => useCommitTargetsGit());
      expect(git.result.current).toBe(false);
      act(() => useCommit.setState({ excludedStagedRepos: new Set(["/p/lib"]) }));
      expect(git.result.current).toBe(true);
      act(() => useCommit.setState({ excludedStagedRepos: both }));
      expect(git.result.current).toBe(false);
      act(() => useCommit.setState({ groupByRepo: false }));
      expect(git.result.current).toBe(true);
    } finally {
      useCommit.setState({ groupByRepo: grouped, excludedStagedRepos: new Set() });
      useProject.setState({ settings: null });
    }
  });

  it("lets the user turn Amend off when settings retarget the commit to Subversion", () => {
    const settings = (includeChangesByDefault: boolean) =>
      ({ vcs: { git: { stagingArea: true }, commit: { nonModal: true, includeChangesByDefault } } }) as never;
    useProject.setState({ settings: settings(false) });
    useCommit.setState({ amend: true });
    try {
      render(<CommitToolWindow />);
      expect(screen.getByRole("button", { name: "Amend Commit" })).toBeEnabled();
      act(() => useProject.setState({ settings: settings(true) }));
      expect(screen.getByRole("checkbox", { name: "Amend" })).toBeChecked();
      expect(screen.getByRole("button", { name: "Amend Commit" })).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Amend and Push…" })).toBeNull();

      act(() => useProject.setState({ settings: settings(false) }));
      expect(screen.getByRole("button", { name: "Amend Commit" })).toBeEnabled();
      act(() => useProject.setState({ settings: settings(true) }));
      fireEvent.click(screen.getByRole("checkbox", { name: "Amend" }));
      expect(screen.queryByRole("checkbox", { name: "Amend" })).toBeNull();
      expect(screen.getByRole("button", { name: "Commit" })).toBeEnabled();
    } finally {
      useProject.setState({ settings: null });
    }
  });

  it("gives a Git file Git's menu while the Subversion root is selected, and back", () => {
    expect(vcsMenuLabel([gitFile])).toBe("Git");
    expect(labels([gitFile])).toEqual(expect.arrayContaining(["Pull…", "Merge…", "Annotate with Git Blame"]));
    expect(labels([gitFile])).not.toContain("Cleanup");
    // Git's actions run for it too, not only show.
    expect(isActionEnabled(getAction("vcs.merge")!, undefined, gitFile)).toBe(true);

    expect(vcsMenuLabel([svnFile])).toBe("Subversion");
    expect(labels([svnFile])).toEqual(expect.arrayContaining(["Cleanup", "Lock…"]));
    expect(labels([svnFile])).not.toContain("Merge…");
  });

  it("shows and runs a file's repository-wide rows for the file's repository (Review N8)", async () => {
    // The Subversion root is selected; a Git file's menu has Git's rows, and runs them on Git.
    expect(labels([gitFile])).toEqual(expect.arrayContaining(["Branches…", "New Tag…", "Reset HEAD…"]));
    expect(labels([gitFile])).not.toContain("Cleanup");
    const row = resolveMenuItems(gitMenuItems({ paths: [gitFile], file: true })).find(
      (item) => item.kind === "item" && item.label === "Reset HEAD…",
    );
    expect(row?.kind === "item" && row.disabled).toBe(false);
    if (row?.kind === "item") row.run?.();
    await vi.waitFor(() => expect(useVcs.getState().repo).toBe("/p/app"));
    // Now the Git repository is selected; a Subversion file's menu has Cleanup and Relocate.
    setContext("vcsKind", "git");
    expect(labels([svnFile])).toEqual(expect.arrayContaining(["Cleanup", "Relocate…"]));
    expect(labels([svnFile])).not.toContain("Reset HEAD…");
  });

  it("selects a working copy for its file's Cleanup or Relocate without loading its lines, and runs it when that fails (Review #2 P1 9)", async () => {
    useVcs.setState({ repo: "/p/app" });
    setContext("vcsKind", "git");
    selected.length = 0;
    const ran = vi.fn();
    const off = registerAction({ id: "test.svnRow", title: "Svn Row", run: ran });
    try {
      // The rows act on the file's working copy by its path (Review #3 Medium 12): nothing is
      // selected first, so no line of it is listed either.
      const items = gitMenuItems({ paths: [svnFile], file: true });
      const relocate = items.find((i) => i.kind === "action" && i.action === "svn.relocate");
      expect(relocate).toMatchObject({ arg: svnFile });
      expect(relocate && "before" in relocate).toBe(false);
      expect(selected).toEqual([]);
      // A `before` that fails (the server is down) still runs the row's action.
      const failing = resolveMenuItems([
        { kind: "action", action: "test.svnRow", before: () => Promise.reject(new Error("E170013")) },
      ])[0];
      if (failing?.kind === "item") failing.run?.();
      await vi.waitFor(() => expect(ran).toHaveBeenCalled());
    } finally {
      off();
    }
  });

  it("offers a Git commit's log actions while the Subversion root is selected", () => {
    const base = { summary: "Fix", parents: ["p0"], message: "Fix", author: "ann", time: 0, refs: [] };
    const commit = { ...base, id: "abc123", repo: "/p/app" } as unknown as Commit;
    const actions = resolveMenuItems(commitMenu(commit))
      .filter((item) => item.kind === "item")
      .map((item) => item.label);
    expect(actions).toEqual(expect.arrayContaining(["Cherry-Pick"]));
    const pick = getAction("vcs.log.cherryPick")!;
    expect(isActionVisible(pick, undefined, commit) && isActionEnabled(pick, undefined, commit)).toBe(true);
    // A revision of the working copy keeps them out.
    const revision = { ...base, id: "7", repo: "/p/wc" } as unknown as Commit;
    expect(isActionVisible(pick, undefined, revision)).toBe(false);
    // Git's tree of a commit (Review #2): a Git commit has it, a working copy's revision not.
    const labelsOf = (c: Commit) =>
      resolveMenuItems(commitMenu(c))
        .filter((item) => item.kind === "item")
        .map((item) => item.label);
    expect(labelsOf(commit)).toContain("Show Repository at Revision");
    expect(labelsOf(revision)).not.toContain("Show Repository at Revision");
  });

  it("shows Git's commit options for checked Git files, whichever root is selected", () => {
    useCommit.setState({ checks: new Map([[svnFile, "none" as const]]), amend: false });
    expect(renderHook(() => useCommitTargetsGit()).result.current).toBe(true);
    useCommit.setState({ checks: new Map([[gitFile, "none" as const]]) });
    expect(renderHook(() => useCommitTargetsGit()).result.current).toBe(false);
  });

  it("keeps Git's index while another root has none; that root's files keep their checkboxes", () => {
    useProject.setState({ settings: { vcs: { git: { stagingArea: true }, commit: { nonModal: true } } } as never });
    try {
      const staged: FileStatus = { ...file(gitFile), staged: "modified", unstaged: null };
      const status = [staged, file(svnFile)];
      useVcs.setState({ status });
      expect(stagingAreaOn()).toBe(true);
      const tree = buildChangeTree(
        status,
        "/p",
        false,
        undefined,
        ["/p/app", "/p/wc"],
        true,
        {},
        true,
        true,
        [],
        [],
        false,
        (path) => hasIndex(path),
      );
      expect(tree.map((n) => [n.group, n.files.map((f) => f.path)])).toEqual([
        ["staged", [gitFile]],
        ["changes", [svnFile]],
      ]);
      // The staged Git file and the checked Subversion file are committed; unchecked, only the Git one.
      useCommit.setState({ checks: new Map() });
      expect(
        currentPlan()
          .included.map((f) => f.path)
          .sort(),
      ).toEqual([gitFile, svnFile].sort());
      useCommit.setState({ checks: new Map([[svnFile, "none" as const]]) });
      expect(currentPlan().included.map((f) => f.path)).toEqual([gitFile]);
      // A project of Subversion working copies only has no index at all.
      useVcs.setState({ roots: ["/p/wc"], kinds: { "/p/wc": "subversion" } });
      expect(stagingAreaOn()).toBe(false);
    } finally {
      useProject.setState({ settings: null });
    }
  });

  it("shelves Git and Subversion files, and checks a working copy's files whole", () => {
    const shelve = getAction("vcs.shelve")!;
    expect(isActionVisible(shelve, undefined, [gitFile])).toBe(true);
    // Issue #7433: the shelf keeps a working copy's changes too.
    expect(isActionVisible(shelve, undefined, [svnFile])).toBe(true);
    // A project without a Git repository has no Stash tab; the Shelf shows once it has shelves.
    expect(stashTabs({ combine: false, shelfCount: 0, stashCount: 0, tab: "changes", noGit: true })).toEqual([]);
    // A block of a Subversion file cannot be left out of the commit (svn commits whole files).
    useCommit.setState({ checks: new Map(), excludedHunks: new Map(), excludedHunkLines: new Map() });
    useVcs.setState({
      byPath: new Map([
        [svnFile, file(svnFile)],
        [gitFile, file(gitFile)],
      ]),
    });
    toggleBlock(svnFile, ["b1", "b2"], "b1");
    expect(useCommit.getState().checks.has(svnFile)).toBe(false);
    toggleBlock(gitFile, ["b1", "b2"], "b1");
    expect(useCommit.getState().checks.get(gitFile)).toBe("hunks");
  });

  it("gives each file of the Changes view its own system's items, whichever root is selected", () => {
    useVcs.setState({ repo: "/p/app" });
    setContext("vcsKind", "git");
    const node = (path: string): ChangeNode => ({
      key: path,
      type: "file",
      label: path.split("/").pop()!,
      group: "changes",
      files: [file(path)],
      path,
    });
    const menu = (path: string) =>
      resolveMenuItems(nodeMenu([node(path)], ["/p/app", "/p/wc"]))
        .filter((item) => item.kind === "item")
        .map((item) => item.label);
    expect(menu(svnFile)).toContain("Annotate");
    expect(menu(svnFile)).not.toContain("Annotate with Git Blame");
    expect(menu(svnFile)).not.toContain("Stash Selected Files…");
    expect(menu(gitFile)).toEqual(expect.arrayContaining(["Annotate with Git Blame", "Stash Selected Files…"]));
  });

  it("follows the staging area and Include changes by default switched one after the other", async () => {
    const settings = (stagingArea: boolean, includeChangesByDefault: boolean) =>
      ({ vcs: { git: { stagingArea }, commit: { nonModal: true, includeChangesByDefault } } }) as never;
    useProject.setState({ settings: settings(false, false) });
    const off = installDraftRevision();
    try {
      const git = renderHook(() => useCommitTargetsGit());
      act(() => useProject.setState({ settings: settings(true, false) }));
      // Git's Commit All, amended.
      expect(git.result.current).toBe(true);
      act(() => useProject.setState({ settings: settings(true, true) }));
      expect(git.result.current).toBe(false);
      act(() => useProject.setState({ settings: settings(false, true) }));
      expect(git.result.current).toBe(commitTargetsGit());
    } finally {
      off();
      useProject.setState({ settings: null });
    }
  });

  it("turns Amend off once only Subversion files are checked (Review N10)", async () => {
    const off = installDraftRevision();
    try {
      // The Git file checked: Amend stays.
      useCommit.setState({ amend: true, checks: new Map([[svnFile, "none" as const]]) });
      expect(useCommit.getState().amend).toBe(true);
      // Only the Subversion file checked: it goes.
      useCommit.setState({ checks: new Map([[gitFile, "none" as const]]) });
      await vi.waitFor(() => expect(useCommit.getState().amend).toBe(false));
    } finally {
      off();
    }
  });

  it("rolls back a working copy's selected rows from the toolbar with the staging area on (Review #3 Medium 14)", async () => {
    const row = (path: string, group: ChangeNode["group"], status: FileStatus = file(path)): ChangeNode => ({
      key: `${group}:${path}`,
      type: "file",
      label: path.split("/").pop()!,
      group,
      files: [status],
      path,
    });
    // Only a working copy's row selected: it rolls back whole (Git's unstaged-side Rollback had nothing).
    expect(rollbackOfSelection([row(svnFile, "changes")])).toEqual({ action: "vcs.rollback", paths: [svnFile] });
    // A Git file's unstaged side keeps Git's own Rollback.
    expect(rollbackOfSelection([row(gitFile, "unstaged")])).toEqual({ action: ROLLBACK_UNSTAGED, paths: [gitFile] });
    // The shortcut in the focused Commit window: the selected working-copy row, not Git's nothing.
    useProject.setState({ settings: { vcs: { git: { stagingArea: true }, commit: { nonModal: true } } } as never });
    setContext("activeToolWindow", "commit");
    useCommit.setState({ selection: [svnFile], unstagedSelection: [] });
    try {
      await getAction("vcs.rollback")!.run({ arg: undefined } as never);
      expect(rollbackDialog).toHaveBeenCalledWith([svnFile]);
    } finally {
      setContext("activeToolWindow", undefined);
      useCommit.setState({ selection: [], unstagedSelection: [] });
      useProject.setState({ settings: null });
    }
    // Actions outside the tree group the rows as the Commit window does.
    useProject.setState({ settings: { vcs: { git: { stagingArea: true }, commit: { nonModal: true } } } as never });
    try {
      expect(currentChangeTree().map((n) => [n.group, n.files.map((f) => f.path)])).toEqual([
        ["unstaged", [gitFile]],
        ["changes", [svnFile]],
      ]);
    } finally {
      useProject.setState({ settings: null });
    }
  });

  it("does not turn Amend on from its shortcut with only the working copy's files checked (Review #3 Medium 13)", async () => {
    useCommit.setState({ amend: false, checks: new Map([[gitFile, "none" as const]]) });
    await getAction("vcs.toggleAmend")!.run({ arg: undefined } as never);
    expect(useCommit.getState().amend).toBe(false);
  });

  it("leaves a Git-only project as it was", () => {
    useVcs.setState({ roots: ["/p/app"], kinds: { "/p/app": "git" }, repo: "/p/app" });
    setContext("vcsKind", "git");
    expect(vcsMenuLabel([gitFile])).toBe("Git");
    expect(labels([gitFile])).toEqual(expect.arrayContaining(["Pull…", "Merge…"]));
  });

  it("leaves an external worktree's files out of the commit plan", () => {
    // An agent task's worktree is read-only here: its files must not reach the plan, or the
    // host rejects that repository after the internal one is already committed.
    const worktreeFile = "/p/wt/src/agent-edit.ts";
    useVcs.setState({
      root: "/p/app",
      roots: ["/p/app", "/p/wt"],
      kinds: { "/p/app": "git", "/p/wt": "git" },
      externalRoots: new Set(["/p/wt"]),
      repo: "/p/app",
      status: [file(gitFile), file(worktreeFile)],
    });
    setContext("vcsKind", "git");
    expect(currentPlan().included.map((f) => f.path)).toEqual([gitFile]);
    expect(currentPlan().repositories).toEqual(["/p/app"]);
  });
});

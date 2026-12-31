/** Undo Commit hands the commit's message back to the project it was undone in. */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  undo: vi.fn(),
  branchInfo: vi.fn(),
  refresh: vi.fn(),
  notify: vi.fn(),
  error: vi.fn(),
  files: [{ path: "a.ts", oldPath: null, version: "100644:two" }],
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => false,
    call: (p: Promise<unknown>) => p,
    commands: {
      ...real.commands,
      vcsBranchInfo: mocks.branchInfo,
      vcsBranches: async () => [],
      vcsCommitFiles: async () => mocks.files,
      vcsUndoCommit: mocks.undo,
    },
  };
});
vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  refreshNow: mocks.refresh,
}));
vi.mock("@/workbench/messages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/messages")>()),
  showError: mocks.error,
}));

import type { BranchInfo, Commit, CommitOptions, FileStatus, Settings } from "@/bindings";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import { provideNotificationService } from "@/workbench/contributions";
import { useChangelists } from "../changelists";
import { flushDraft, installCommitMessages, messageHistory, savedDraft, useCommit } from "../commitStore";
import { VcsDialogHost } from "../dialogs";
import { initialCheck } from "../changes";
import { commitInclusionKey } from "../commitInclusionStorage";
import { currentPlan, followStaging } from "../commitSelection";
import { undoCommit } from "../rebase";
import { stagingAreaOn } from "../staging";
import { useVcs } from "../store";

const commit = { id: "c2", parents: ["c1"], summary: "Add parser", message: "Add parser\n\nBody" } as Commit;
const branch = { head: "main", headCommit: "c2", upstream: null, ahead: 0, behind: 0, operation: null } as BranchInfo;
const lists = { lists: [{ id: "default", name: "Changes", comment: "" }], active: "default", files: {} };

const open = (root: string, stagingArea: boolean) =>
  act(() => {
    useProject.setState({
      project: { root } as never,
      settings: { vcs: { git: { stagingArea }, commit: { nonModal: true } } } as Settings,
    });
    useVcs.setState({ root, repo: root, roots: [root], kinds: { [root]: "git" }, status: [], branch: null });
    useChangelists.setState({ root, loaded: true, state: lists });
  });
/** Another project takes the window, and its user types a message. */
const switchProject = (stagingArea: boolean) => {
  open("/other", stagingArea);
  act(() => useCommit.setState({ message: "typed in the other project" }));
};
const chooseChanges = async () => {
  await screen.findByRole("dialog", { name: "Select Target Changelist" });
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
};

let dispose: () => void;

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  mocks.refresh.mockResolvedValue(undefined);
  mocks.branchInfo.mockResolvedValue(branch);
  mocks.undo.mockResolvedValue(commit.message);
  provideNotificationService({ notify: mocks.notify } as never);
  useCommit.setState({ message: "", messageChangelist: "default", amend: false });
  dispose = installCommitMessages();
  render(<VcsDialogHost />);
});

afterEach(() => {
  dispose();
  cleanup();
  useVcs.setState({ roots: [], root: null, repo: null, kinds: {} });
  useProject.setState({ settings: null, project: null });
});

describe.each([
  ["the staging area", true],
  ["changelists", false],
])("with %s", (_, stagingArea) => {
  const undo = async () => {
    const done = undoCommit(commit);
    if (!stagingArea) await chooseChanges();
    return done;
  };

  it("puts the message in the commit field", async () => {
    open("/p", stagingArea);
    await act(undo);
    expect(useCommit.getState().message).toBe(commit.message);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ level: "info" }));
  });

  it("leaves a project opened meanwhile alone and keeps the message in its own project's history", async () => {
    open("/p", stagingArea);
    const running = deferred<string>();
    mocks.undo.mockReturnValue(running.promise);
    const done = undo();
    await waitFor(() => expect(mocks.undo).toHaveBeenCalled());
    switchProject(stagingArea);
    await act(async () => {
      running.resolve(commit.message);
      await done;
    });
    flushDraft();
    expect(useCommit.getState().message).toBe("typed in the other project");
    expect(savedDraft("/other")).toBe("typed in the other project");
    expect(messageHistory("/other")).toEqual([]);
    expect(messageHistory("/p")).toEqual([commit.message]);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("still reports a failure after another project is opened", async () => {
    open("/p", stagingArea);
    const running = deferred<string>();
    mocks.undo.mockReturnValue(running.promise);
    const done = undo();
    await waitFor(() => expect(mocks.undo).toHaveBeenCalled());
    switchProject(stagingArea);
    await act(async () => {
      running.reject(new Error("index.lock exists"));
      await done;
    });
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Undo commit c2 failed", body: "index.lock exists" }),
    );
    expect(useCommit.getState().message).toBe("typed in the other project");
    expect(messageHistory("/p")).toEqual([]);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});

it("does not undo anything once another project is open", async () => {
  open("/p", true);
  const reading = deferred<BranchInfo>();
  mocks.branchInfo.mockReturnValue(reading.promise);
  const done = undoCommit(commit);
  switchProject(true);
  await act(async () => {
    reading.resolve(branch);
    await done;
  });
  expect(mocks.undo).not.toHaveBeenCalled();
  expect(mocks.error).not.toHaveBeenCalled();
});

describe("a file edited after Undo Commit (#15782)", () => {
  const row = (relPath: string, stagedVersion: string, more: Partial<FileStatus> = {}): FileStatus => ({
    path: `/p/${relPath}`,
    relPath,
    staged: "modified",
    unstaged: null,
    renamedFrom: null,
    stagedVersion,
    ...more,
  });
  const edited = { unstaged: "modified" } as const;
  const show = (...status: FileStatus[]) => act(() => useVcs.setState({ status, statusLoaded: true }));
  /** Undoes the commit of `a.ts`, after which Git reports `status`. */
  const undo = async (...status: FileStatus[]) => {
    mocks.refresh.mockImplementation(async () => useVcs.setState({ status, statusLoaded: true }));
    await act(async () => {
      const done = undoCommit(commit);
      if (!stagingAreaOn()) await chooseChanges();
      await done;
    });
  };

  beforeEach(() => {
    open("/p", false);
    useCommit.setState({ checks: new Map(), undone: new Map() });
    mocks.files = [
      { path: "a.ts", oldPath: null, version: "100644:two" },
      { path: "picked.ts", oldPath: null, version: "100644:p" },
    ];
  });

  it("is committed whole, while picked hunks stay picked", async () => {
    await undo(row("a.ts", "100644:two"), row("picked.ts", "100644:p", edited));
    show(row("a.ts", "100644:two", edited), row("picked.ts", "100644:p", edited));
    expect(currentPlan().stage).toEqual(["/p/a.ts"]);
    expect(currentPlan().included).toHaveLength(2);
    expect(useVcs.getState().status.map((f) => initialCheck(f))).toEqual(["all", "staged"]);

    act(() => useCommit.setState({ checks: new Map([["/p/a.ts", "none" as const]]) }));
    expect(currentPlan()).toMatchObject({ included: [{ path: "/p/picked.ts" }], stage: [], exclude: ["/p/a.ts"] });
  });

  it.each([
    ["other changes are staged in it", "100644:other"],
    ["its mode is staged", "100755:two"],
  ])("follows what is staged once %s", async (_, version) => {
    await undo(row("a.ts", "100644:two"));
    show(row("a.ts", version, edited));
    expect(currentPlan()).toMatchObject({ stage: [], included: [{ path: "/p/a.ts" }] });
    // Also when that leads back to the same copy: it was picked now.
    show(row("a.ts", "100644:two", edited));
    expect(currentPlan().stage).toEqual([]);
  });

  it.each([
    ["it had other changes open at the undo", row("a.ts", "100644:two", edited)],
    ["more than the commit's changes were staged in it", row("a.ts", "100644:mine")],
  ])("follows what is staged when %s", async (_, undone) => {
    await undo(undone);
    show({ ...undone, ...edited });
    expect(currentPlan().stage).toEqual([]);
  });

  it("stays whole through a second undo and with a rename", async () => {
    const renamed = { staged: "renamed", renamedFrom: "old.ts" } as const;
    await undo(row("a.ts", "100644:two", renamed));
    show(row("a.ts", "100644:two", { ...renamed, ...edited }));
    mocks.files = [{ path: "a.ts", oldPath: null, version: "100644:one" }];
    await undo(row("a.ts", "100644:two", { ...renamed, ...edited }));
    expect(currentPlan().stage).toEqual(["/p/a.ts"]);
  });

  it("is not looked up on disk once its path is gone, which may be a folder now", async () => {
    await undo(row("a.ts", "100644:two"));
    show(row("a.ts", "100644:two", { unstaged: "deleted" }));
    expect(currentPlan()).toMatchObject({ stage: [], included: [{ path: "/p/a.ts" }] });
    show(row("a.ts", "100644:two", edited));
    expect(currentPlan().stage).toEqual(["/p/a.ts"]);
  });

  it("is committed as staged when something else is staged while the commit is prepared", async () => {
    await undo(row("a.ts", "100644:two"));
    show(row("a.ts", "100644:two", edited), row("b.ts", "100644:b"));
    const plan = currentPlan();
    const options = { stage: ["/p/a.ts", "/p/b.ts"] } as CommitOptions;
    expect(followStaging(options, plan)).toEqual(options);
    act(() => useCommit.setState({ checks: new Map([["/p/a.ts", "all" as const]]) }));
    const ticked = currentPlan();
    show(row("a.ts", "100644:other", edited), row("b.ts", "100644:b"));
    expect(followStaging(options, plan).stage).toEqual(["/p/b.ts"]);
    // The user's own tick means all of the file.
    expect(followStaging(options, ticked)).toEqual(options);
  });

  it("is forgotten with the project and stores nothing", async () => {
    await undo(row("a.ts", "100644:two"));
    expect(localStorage.getItem(commitInclusionKey("/p", null)!)).toBeNull();
    act(() => useVcs.setState({ root: "/other", repo: "/other", roots: ["/other"], status: [], statusLoaded: false }));
    act(() => useVcs.setState({ root: "/p", repo: "/p", roots: ["/p"], status: [], statusLoaded: false }));
    show(row("a.ts", "100644:two", edited));
    expect(currentPlan().stage).toEqual([]);
  });

  it("commits what is staged with the staging area", async () => {
    open("/p", true);
    await undo(row("a.ts", "100644:two"));
    show(row("a.ts", "100644:two", edited));
    expect(currentPlan()).toMatchObject({ stage: [], included: [{ path: "/p/a.ts" }] });
    expect(useCommit.getState().undone.size).toBe(0);
  });
});

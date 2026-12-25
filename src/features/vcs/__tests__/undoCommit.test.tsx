/** Undo Commit hands the commit's message back to the project it was undone in. */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  undo: vi.fn(),
  branchInfo: vi.fn(),
  refresh: vi.fn(),
  notify: vi.fn(),
  error: vi.fn(),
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
      vcsCommitFiles: async () => [{ path: "a.ts", oldPath: null }],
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

import type { BranchInfo, Commit, Settings } from "@/bindings";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import { provideNotificationService } from "@/workbench/contributions";
import { useChangelists } from "../changelists";
import { flushDraft, installCommitMessages, messageHistory, savedDraft, useCommit } from "../commitStore";
import { VcsDialogHost } from "../dialogs";
import { undoCommit } from "../rebase";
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

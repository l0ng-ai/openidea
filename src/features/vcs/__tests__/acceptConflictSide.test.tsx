import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FileStatus } from "@/bindings";

const ipc = vi.hoisted(() => ({ accepted: undefined as undefined | (() => void) }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const pending = () => new Promise<never>(() => {});
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsAcceptConflictSide: () =>
        new Promise((resolve) => (ipc.accepted = () => resolve({ status: "ok", data: null }))),
      // The status of a large repository takes a while.
      vcsRoots: pending,
      vcsStatus: pending,
      vcsBranchInfo: pending,
    },
  };
});

import { showConflictsDialog } from "../conflictsUi";
import { VcsDialogHost } from "../dialogs";
import { conflictedFiles, useVcs } from "../store";

const conflicted = (path: string): FileStatus => ({
  path,
  relPath: path.split("/").pop()!,
  staged: null,
  unstaged: "conflicted",
  renamedFrom: null,
});

beforeEach(() =>
  useVcs.setState({
    available: true,
    root: "/p",
    repo: "/p",
    roots: ["/p"],
    kinds: { "/p": "git" },
    operations: { "/p": "merge" },
    resolvedConflicts: new Set(),
    status: [conflicted("/p/a.ts"), conflicted("/p/b.ts")],
  }),
);
afterEach(() =>
  useVcs.setState({
    available: false,
    roots: [],
    kinds: {},
    operations: {},
    status: [],
    root: null,
    repo: null,
    resolvedConflicts: new Set(),
  }),
);

it("lists an accepted file as resolved without waiting for the next status", async () => {
  render(<VcsDialogHost />);
  act(() => showConflictsDialog());
  await screen.findByText("2 files with conflicts");
  const theirs = screen.getByRole("button", { name: "Accept Theirs" });
  fireEvent.click(theirs);
  expect(theirs).toBeDisabled();
  expect(screen.getByRole("button", { name: "Accept Yours" })).toBeDisabled();

  await waitFor(() => expect(ipc.accepted).toBeDefined());
  await act(async () => ipc.accepted!());
  await screen.findByText("1 file with conflicts");
  expect(conflictedFiles().map((f) => f.path)).toEqual(["/p/b.ts"]);
  expect([...useVcs.getState().resolvedConflicts]).toEqual(["/p/a.ts"]);
  expect(screen.getByText("a.ts")).toHaveAttribute("data-resolved");
});

import { beforeEach, expect, it, vi } from "vitest";
import type { FileStatus, LineHunk } from "@/bindings";

const git = vi.hoisted(() => ({
  head: "",
  disk: "",
  index: "",
  hunks: [] as unknown[],
  commit: vi.fn(),
  saveStaged: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {},
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => false,
    call: (p: Promise<unknown>) => p,
    commands: {
      ...real.commands,
      vcsConfigGet: async () => "configured",
      vcsFileAt: async () => git.head,
      vcsFileMode: async () => "100644",
      fsReadText: async () => git.disk,
      vcsDiffHunks: async () => git.hunks,
      vcsStagedText: async () => ({ text: git.index, version: "v1" }),
      vcsCommit: git.commit,
      vcsSaveStagedText: git.saveStaged,
    },
  };
});
vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  refreshNow: async () => {},
}));

import { useProject } from "@/platform/project";
import { provideNotificationService } from "@/workbench/contributions";
import { commitHunk } from "../commitHunk";
import { useCommit } from "../commitStore";
import { hunkKeys } from "../hunks";
import { useVcs } from "../store";

const FILE = "/p/a.txt";
const notify = vi.fn();
const hunk = (line: number, oldText: string): LineHunk => ({
  kind: "modified",
  start: line,
  lines: 1,
  oldStart: line,
  oldLines: 1,
  oldText,
});
const first = { ...hunk(0, "one\n"), path: FILE, repo: "/p", newText: "ONE\n" };

function open(file: Partial<FileStatus> = {}) {
  const status = { path: FILE, relPath: "a.txt", staged: null, unstaged: "modified", ...file } as FileStatus;
  useVcs.setState({
    available: true,
    statusLoaded: true,
    error: null,
    root: "/p",
    repo: "/p",
    roots: ["/p"],
    kinds: { "/p": "git" },
    status: [status],
    byPath: new Map([[FILE, status]]),
    operations: {},
    heads: {},
  });
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  git.head = "one\ntwo\nthree\n";
  git.disk = "ONE\ntwo\nTHREE\n";
  git.index = git.head;
  git.hunks = [hunk(0, "one\n"), hunk(2, "three\n")];
  git.commit.mockImplementation(async () => {
    git.index = "ONE\ntwo\nthree\n";
    return "c1";
  });
  provideNotificationService({ notify } as never);
  useProject.setState({ settings: null, project: { root: "/p" } as never });
  useCommit.setState({ message: "Draft", amend: false, checks: new Map(), operation: null });
  open();
});

it("commits the shown change alone and keeps the Commit window's draft", async () => {
  expect(await commitHunk(first, " Rename one \n")).toBe(true);
  expect(git.commit).toHaveBeenCalledOnce();
  const [root, message, options] = git.commit.mock.calls[0]!;
  expect([root, message]).toEqual(["/p", "Rename one"]);
  expect(options).toMatchObject({
    amend: false,
    stage: [],
    exclude: ["/p"],
    partial: [{ path: FILE, prepared: { text: "ONE\ntwo\nthree\n" } }],
  });
  expect(options.partial[0].hunks).toEqual([{ start: 0, lines: 1, oldStart: 0, oldLines: 1 }]);
  expect(useCommit.getState()).toMatchObject({ message: "Draft", operation: null, committingHunk: false });
  expect(git.saveStaged).not.toHaveBeenCalled();
});

it("commits nothing when the change is no longer the one shown", async () => {
  git.disk = "ONCE\ntwo\nTHREE\n";
  expect(await commitHunk(first, "Rename one")).toBeFalsy();
  expect(git.commit).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error" }));
});

it("puts another staged change of the file back after the commit", async () => {
  open({ staged: "modified" });
  git.index = "one\ntwo\nTHREE\n";
  expect(await commitHunk(first, "Rename one")).toBe(true);
  expect(git.saveStaged).toHaveBeenCalledWith(FILE, "v1", "ONE\ntwo\nTHREE\n");
});

it("refuses when a different edit of the same lines is staged", async () => {
  open({ staged: "modified" });
  git.index = "uno\ntwo\nthree\n";
  expect(await commitHunk(first, "Rename one")).toBeFalsy();
  expect(git.commit).not.toHaveBeenCalled();
});

it("keeps the other changes' checkboxes", async () => {
  useCommit.setState({ checks: new Map([[FILE, "none"]]) });
  await commitHunk(first, "Rename one");
  expect(useCommit.getState().checks.get(FILE)).toBe("none");
});

it("shifts an excluded block's HEAD range after committing an insertion above it", async () => {
  const inserted = { ...hunk(0, ""), kind: "added" as const, oldLines: 0 };
  const second = { ...hunk(1, "two\n"), start: 2 };
  const third = { ...hunk(3, "four\n"), start: 4 };
  const hunks = [inserted, second, third];
  git.head = "one\ntwo\nthree\nfour\n";
  git.disk = "added\none\nTWO\nthree\nFOUR\n";
  git.hunks = hunks;
  const key = hunkKeys(git.disk, hunks)[1]!;
  useCommit.setState({ checks: new Map([[FILE, "hunks"]]), excludedHunks: new Map([[FILE, new Set([key])]]) });
  expect(await commitHunk({ ...first, ...inserted, newText: "added\n" }, "Add one")).toBe(true);
  const shifted = hunkKeys(git.disk, [{ ...second, oldStart: 2 }]);
  expect(useCommit.getState().excludedHunks.get(FILE)).toEqual(new Set(shifted));
});

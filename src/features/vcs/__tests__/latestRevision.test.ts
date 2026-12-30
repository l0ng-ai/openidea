import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BranchInfo, FileStatus } from "@/bindings";
import { getAction, isActionEnabled } from "@/platform/actions";
import { registerVcsActions } from "../actions";
import { useVcs } from "../store";

const mocks = vi.hoisted(() => ({
  files: vi.fn(),
  branch: vi.fn(),
  entries: vi.fn(),
  diff: vi.fn(),
  notify: vi.fn(),
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  maybeEditorService: () => ({ activePath: () => "/repo/file.txt" }),
  notifications: () => ({ notify: mocks.notify }),
}));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      vcsRevisionFiles: mocks.files,
      vcsBranchInfo: mocks.branch,
      vcsDiffEntries: mocks.entries,
    },
  };
});
vi.mock("../diffInput", async (original) => ({
  ...(await original<typeof import("../diffInput")>()),
  openVcsDiff: mocks.diff,
}));

const ID = "vcs.compareWithLatest";
const ok = <T>(data: T) => ({ status: "ok" as const, data });
const branch = (info: Partial<BranchInfo>) =>
  mocks.branch.mockResolvedValue(ok({ head: "main", upstream: null, upstreamTracking: null, ...info }));
const status = (fs: Partial<FileStatus>) =>
  useVcs.setState({
    byPath: new Map([[fs.path!, { renamedFrom: null, staged: null, unstaged: null, ...fs } as FileStatus]]),
  });
const run = (arg?: unknown) => getAction(ID)!.run({ arg, ctx: { vcsAvailable: true } });

let dispose: () => void;
beforeEach(async () => {
  vi.clearAllMocks();
  useVcs.setState({ roots: ["/repo", "/repo/nested"], statusLoaded: true, heads: {}, byPath: new Map() });
  mocks.files.mockResolvedValue(ok(["file.txt", "old.txt"]));
  mocks.entries.mockResolvedValue(ok([{ mode: "100644", gitlink: null }]));
  branch({ upstream: "origin/main" });
  dispose = registerVcsActions();
  await vi.waitFor(() => expect(isActionEnabled(getAction(ID)!, { vcsAvailable: true })).toBe(true));
});
afterEach(() => dispose());

describe("Compare with Latest Repository Version", () => {
  it("compares the active file with the tracked branch", async () => {
    await run();
    expect(mocks.branch).toHaveBeenCalledWith("/repo");
    expect(mocks.diff).toHaveBeenCalledWith({
      path: "/repo/file.txt",
      left: { type: "rev", rev: "origin/main", label: "origin/main", path: "/repo/file.txt" },
      right: { type: "worktree" },
      line: undefined,
    });
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("asks the file's own repository, and opens at the caret line of the editor menu", async () => {
    await run({ path: "/repo/nested/old.txt", line: 4 });
    expect(mocks.branch).toHaveBeenCalledWith("/repo/nested");
    expect(mocks.diff).toHaveBeenCalledWith(expect.objectContaining({ path: "/repo/nested/old.txt", line: 4 }));
  });

  it("compares with HEAD when the branch tracks none", async () => {
    branch({});
    await run();
    expect(mocks.diff.mock.calls[0]![0].left).toMatchObject({ rev: "HEAD" });
  });

  it("finds a file renamed in the index under its committed name", async () => {
    status({ path: "/repo/new.txt", relPath: "new.txt", renamedFrom: "old.txt", staged: "renamed" });
    await run("/repo/new.txt");
    expect(mocks.diff.mock.calls[0]![0]).toMatchObject({ path: "/repo/new.txt", left: { path: "/repo/old.txt" } });
  });

  it("finds a file the tracked branch has renamed the same way", async () => {
    status({ path: "/repo/new.txt", relPath: "new.txt", renamedFrom: "old.txt", staged: "renamed" });
    mocks.entries.mockImplementation(async (asked: { path: string }[]) =>
      ok(asked.map(({ path }) => (path === "/repo/new.txt" ? { mode: "100644", gitlink: null } : null))),
    );
    await run("/repo/new.txt");
    expect(mocks.diff.mock.calls[0]![0]).toMatchObject({ path: "/repo/new.txt", left: { path: "/repo/new.txt" } });
  });

  it("says so when the tracked branch lacks the file", async () => {
    mocks.entries.mockResolvedValue(ok([null]));
    await run();
    expect(mocks.diff).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "info", title: "file.txt does not exist in origin/main" }),
    );
  });

  it("doesn't pass HEAD off as the repository's version when the tracked branch is gone", async () => {
    branch({ upstreamTracking: { remote: "origin", branch: "feature/x" } });
    await run();
    expect(mocks.diff).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "origin/feature/x is not fetched, or no longer exists" }),
    );
  });

  it("reports a repository that can't be read", async () => {
    mocks.branch.mockRejectedValue(new Error("Cannot read repository"));
    await run();
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", body: "Cannot read repository" }),
    );
  });

  it("opens nothing when the project was switched meanwhile", async () => {
    mocks.entries.mockImplementation(async () => {
      useVcs.setState({ roots: ["/other"] });
      return ok([{ mode: "100644", gitlink: null }]);
    });
    await run();
    expect(mocks.diff).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("is off for folders, new files and files outside Git", () => {
    const enabled = (path: string) => isActionEnabled(getAction(ID)!, { vcsAvailable: true }, path);
    expect(enabled("/repo/folder")).toBe(false);
    expect(enabled("/outside/file.txt")).toBe(false);
    status({ path: "/repo/file.txt", relPath: "file.txt", staged: "added" });
    expect(enabled("/repo/file.txt")).toBe(false);
  });

  it("is off for a Subversion file while a Git root is selected", () => {
    useVcs.setState({ roots: ["/repo", "/wc"], kinds: { "/wc": "subversion" } });
    try {
      expect(isActionEnabled(getAction(ID)!, { vcsAvailable: true, vcsKind: "git" }, "/wc/notes.txt")).toBe(false);
      expect(isActionEnabled(getAction(ID)!, { vcsAvailable: true, vcsKind: "git" }, "/repo/file.txt")).toBe(true);
    } finally {
      useVcs.setState({ kinds: {} });
    }
  });
});

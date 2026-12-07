import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileStatus } from "@/bindings";

const mocks = vi.hoisted(() => ({
  scope: vi.fn(),
  entries: vi.fn(),
  choose: vi.fn(),
  open: vi.fn(),
  show: vi.fn(),
  notify: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, vcsCompareScope: mocks.scope, vcsDiffEntries: mocks.entries } };
});
vi.mock("../RevisionChooser", () => ({ chooseRepositoryRevision: mocks.choose }));
vi.mock("../diffInput", () => ({ openDiff: mocks.open, openVcsDiff: mocks.open }));
vi.mock("../operations", () => ({ showPathComparison: mocks.show }));
vi.mock("@/workbench/contributions", () => ({ notifications: () => ({ notify: mocks.notify }) }));
import { useProject } from "@/platform/project";
import { comparePathsWithRevision, showDirectoryWorkingDiff } from "../comparePaths";
import { useVcs } from "../store";

afterEach(() => {
  vi.clearAllMocks();
  useProject.setState({ project: null });
  useVcs.setState({ status: [], byPath: new Map() });
});

describe("comparison flow", () => {
  it("keeps a single file's direct revision → worktree diff and uses its own repository's picker", async () => {
    mocks.scope.mockResolvedValue({
      status: "ok",
      data: { repositories: ["/server"], singleFile: true, skippedPaths: [] },
    });
    mocks.choose.mockResolvedValue({ rev: "main", repositories: ["/server"] });
    await comparePathsWithRevision(["/server/a.ts"]);
    expect(mocks.choose).toHaveBeenCalledWith("Compare with Branch or Revision", {
      repositories: ["/server"],
      tags: true,
    });
    expect(mocks.open).toHaveBeenCalledWith({
      path: "/server/a.ts",
      left: { type: "rev", rev: "main", label: "main" },
      right: { type: "worktree" },
    });
    expect(mocks.show).not.toHaveBeenCalled();
  });

  it("applies shared revisions across the selection so missing revisions are reported, and preserves repo-specific choices", async () => {
    mocks.scope.mockResolvedValue({
      status: "ok",
      data: { repositories: ["/client", "/server", "/admin"], singleFile: false, skippedPaths: [] },
    });
    mocks.choose.mockResolvedValue({ rev: "main", repositories: ["/client", "/server"] });
    await comparePathsWithRevision(["/workspace"]);
    expect(mocks.show).toHaveBeenLastCalledWith(["/workspace"], "main", null);
    mocks.choose.mockResolvedValue({ rev: "feature", repositories: ["/server"] });
    await comparePathsWithRevision(["/workspace"]);
    expect(mocks.show).toHaveBeenLastCalledWith(["/workspace"], "feature", ["/server"]);
  });

  it("reports non-repository selections before opening a picker", async () => {
    mocks.scope.mockResolvedValue({
      status: "ok",
      data: { repositories: [], singleFile: false, skippedPaths: ["/workspace/loose/"] },
    });
    useProject.setState({ project: { root: "/workspace", name: "workspace" } as never });
    await comparePathsWithRevision(["/workspace/loose"]);
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Selection is outside Git repositories", body: "loose/" }),
    );
    expect(mocks.choose).not.toHaveBeenCalled();
  });

  it("reuses the tree against HEAD for Show Diff on folders", async () => {
    mocks.scope.mockResolvedValue({
      status: "ok",
      data: { repositories: ["/server"], singleFile: false, skippedPaths: [] },
    });
    expect(await showDirectoryWorkingDiff(["/server/src"])).toBe(true);
    expect(mocks.show).toHaveBeenCalledWith(["/server/src"], "HEAD", null);
  });

  it("keeps a changed gitlink in the file diff even when it is a directory", async () => {
    const path = "/server/modules/vendor";
    const file = { path, relPath: "modules/vendor", unstaged: "modified", staged: null, renamedFrom: null } as const;
    useVcs.setState({ status: [file], byPath: new Map([[path, file]]) });
    mocks.scope.mockResolvedValue({
      status: "ok",
      data: { repositories: [path], singleFile: false, skippedPaths: [] },
    });
    mocks.entries.mockResolvedValue({ status: "ok", data: [{ mode: "160000", gitlink: null }, null, null] });
    expect(await showDirectoryWorkingDiff([path])).toBe(false);
    expect(mocks.show).not.toHaveBeenCalled();
  });

  it("opens changed files as the file diff chain instead of a comparison window", async () => {
    const files = ["/server/a.ts", "/server/b.ts"].map((path) => ({
      path,
      relPath: path.slice("/server/".length),
      unstaged: "modified",
      staged: null,
      renamedFrom: null,
    })) as FileStatus[];
    useVcs.setState({ status: files, byPath: new Map(files.map((f) => [f.path, f])) });
    mocks.scope.mockResolvedValue({
      status: "ok",
      data: { repositories: ["/server"], singleFile: false, skippedPaths: [] },
    });
    expect(await showDirectoryWorkingDiff(["/server/a.ts", "/server/b.ts"])).toBe(false);
    expect(mocks.show).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { commands } from "@/platform/ipc";
import { reviewLocalChanges } from "../LocalChangesReviewDialog";
import * as vcsOps from "../ops";
import { useVcs } from "../store";
import { svnRevertRevision } from "../svnMerge";

vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((line: string) => void) | null = null;
  },
}));

vi.mock("../LocalChangesReviewDialog", () => ({
  reviewLocalChanges: vi.fn(),
}));

vi.mock("../store", async (orig) => {
  const actual = await orig<typeof import("../store")>();
  return {
    ...actual,
    refreshNow: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      svnRevertRevision: vi.fn(),
    },
  };
});

describe("Subversion Reverse Merge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useVcs.setState({ roots: ["/wc"], repo: "/wc", status: [] });
    vi.spyOn(vcsOps, "saveAll").mockResolvedValue(new Set());
    vi.mocked(reviewLocalChanges).mockResolvedValue({ mode: "normal", files: [] });
  });

  it("reverse-merges a single Subversion revision via svnRevertRevision", async () => {
    vi.mocked(commands.svnRevertRevision).mockResolvedValueOnce({
      status: "ok",
      data: { updated: 0, added: 0, deleted: 1, conflicted: 0, output: ["D    feat.txt"] },
    });

    await svnRevertRevision("/wc", "r12");
    expect(vcsOps.saveAll).toHaveBeenCalled();
    expect(commands.svnRevertRevision).toHaveBeenCalledWith("/wc", expect.any(Number), 12, expect.anything());
  });

  it("asks about local changes first and stops when the review is cancelled", async () => {
    useVcs.setState({
      status: [{ path: "/wc/a.txt", relPath: "a.txt", staged: null, unstaged: "modified", renamedFrom: null } as never],
    });
    vi.mocked(reviewLocalChanges).mockResolvedValueOnce(null);

    await svnRevertRevision("/wc", "12");
    expect(reviewLocalChanges).toHaveBeenCalledWith("svnMerge", [["/wc", ["a.txt"]]], false);
    expect(commands.svnRevertRevision).not.toHaveBeenCalled();
  });
});

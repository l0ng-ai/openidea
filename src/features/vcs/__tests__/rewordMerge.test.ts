import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BranchInfo, Commit } from "@/bindings";

const mocks = vi.hoisted(() => ({
  vcsBranchInfo: vi.fn<(repo: string | null) => Promise<BranchInfo>>(),
  vcsBranches: vi.fn<() => Promise<unknown[]>>(),
  vcsMergeBase: vi.fn<(repo: string | null, a: string, b: string) => Promise<string | null>>(),
  vcsReword: vi.fn<(repo: string | null, id: string, msg: string) => Promise<{ before: string; after: string }>>(),
  promptCommitMessage: vi.fn<() => Promise<string | null>>(),
  showError: vi.fn(),
  notify: vi.fn(),
  refreshNow: vi.fn(async () => {}),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    call: <T>(p: Promise<T>) => p,
    commands: {
      ...actual.commands,
      vcsBranchInfo: (repo: string | null) => mocks.vcsBranchInfo(repo),
      vcsBranches: () => mocks.vcsBranches(),
      vcsMergeBase: (repo: string | null, a: string, b: string) => mocks.vcsMergeBase(repo, a, b),
      vcsReword: (repo: string | null, id: string, msg: string) => mocks.vcsReword(repo, id, msg),
    },
  };
});

vi.mock("../CommitMessageDialog", () => ({
  promptCommitMessage: (...args: unknown[]) => (mocks.promptCommitMessage as (...a: unknown[]) => unknown)(...args),
}));

vi.mock("@/workbench/messages", () => ({
  ask: vi.fn(),
  showError: (...args: unknown[]) => mocks.showError(...args),
}));

vi.mock("@/workbench/contributions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/workbench/contributions")>();
  return {
    ...actual,
    notifications: () => ({ notify: mocks.notify }),
  };
});

vi.mock("../store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../store")>();
  return {
    ...actual,
    currentRepo: () => "/repo",
    refreshNow: () => mocks.refreshNow(),
    useVcs: { getState: () => ({ root: "/repo" }) },
  };
});

const { editCommitMessage } = await import("../rebase");

function makeCommit(id: string, parents: string[], message = "Merge branch 'main' into dev"): Commit {
  return {
    id,
    shortId: id.slice(0, 8),
    parents,
    author: "Dev",
    email: "dev@example.com",
    timeMs: 0,
    summary: message.split("\n")[0]!,
    message,
    messageTruncated: false,
    refs: [],
  };
}

function makeBranch(headCommit: string): BranchInfo {
  return {
    head: "dev",
    headCommit,
    upstream: null,
    ahead: 0,
    behind: 0,
    operation: null,
  };
}

describe("editCommitMessage on merge commits", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.vcsBranches.mockResolvedValue([]);
    mocks.promptCommitMessage.mockResolvedValue("Merged main into dev (custom)");
    mocks.vcsReword.mockResolvedValue({ before: "m1111111", after: "m2222222" });
  });

  it("allows editing the commit message of a merge commit at HEAD", async () => {
    const merge = makeCommit("m1111111", ["p1", "p2"]);
    mocks.vcsBranchInfo.mockResolvedValue(makeBranch(merge.id));

    await editCommitMessage(merge);

    expect(mocks.showError).not.toHaveBeenCalled();
    expect(mocks.promptCommitMessage).toHaveBeenCalledWith(
      "Edit Commit Message",
      expect.stringContaining("m1111111"),
      merge.message,
    );
    expect(mocks.vcsReword).toHaveBeenCalledWith("/repo", merge.id, "Merged main into dev (custom)");
  });

  it("allows editing an earlier merge commit in the current branch", async () => {
    const merge = makeCommit("m1111111", ["p1", "p2"]);
    mocks.vcsBranchInfo.mockResolvedValue(makeBranch("head9999"));
    mocks.vcsMergeBase.mockResolvedValue(merge.id);
    mocks.vcsReword.mockResolvedValue({ before: "head9999", after: "headnew0" });

    await editCommitMessage(merge);

    expect(mocks.showError).not.toHaveBeenCalled();
    expect(mocks.vcsMergeBase).toHaveBeenCalledWith("/repo", merge.id, "head9999");
    expect(mocks.vcsReword).toHaveBeenCalledWith("/repo", merge.id, "Merged main into dev (custom)");
  });

  it("refuses commits not in the current branch", async () => {
    const other = makeCommit("side1111", ["p1", "p2"]);
    mocks.vcsBranchInfo.mockResolvedValue(makeBranch("head9999"));
    mocks.vcsMergeBase.mockResolvedValue("base0000");

    await editCommitMessage(other);

    expect(mocks.showError).toHaveBeenCalledWith(
      "Cannot edit commit message",
      "The commit is not in the current branch",
    );
    expect(mocks.vcsReword).not.toHaveBeenCalled();
  });
});

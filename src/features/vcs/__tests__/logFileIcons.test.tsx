import type { ChangedFile, Commit } from "@/bindings";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  presentations: vi.fn(),
  vcsCommitFiles: vi.fn(),
  vcsCommitsChanges: vi.fn(),
  vcsDiffRevisions: vi.fn(),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      vcsCommitFiles: mocks.vcsCommitFiles,
      vcsCommitsChanges: mocks.vcsCommitsChanges,
      vcsDiffRevisions: mocks.vcsDiffRevisions,
      vcsTags: () => ok([]),
      vcsLog: () => ok([]),
      vcsConfigGet: () => ok(null),
      jvmFilePresentations: mocks.presentations,
    },
  };
});

vi.mock("@/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui")>()),
  Icon: ({ name }: { name: string }) => <span data-testid={`icon-${name}`} />,
}));

import { useProject } from "@/platform/project";
import { useBuildPresentation } from "@/platform/projectPresentation";
import { useProjectRoots } from "@/platform/projectRoots";
import { CommitDetails } from "../log/CommitDetails";
import { DEFAULT_LOG_OPTIONS, useLogOptions } from "../logOptions";
import { emptyFilters, useGitLog } from "../logStore";
import { useVcs } from "../store";

const commit: Commit = {
  id: "c".repeat(40),
  shortId: "c".repeat(8),
  parents: ["p".repeat(40)],
  author: "A",
  email: "a@example.com",
  committer: "A",
  committerEmail: "a@example.com",
  timeMs: 0,
  summary: "Change",
  message: "Change",
  messageTruncated: false,
  refs: [],
  commitTimeMs: 0,
};

const files: ChangedFile[] = [
  { path: "src/main/java/Order.java", kind: "modified", oldPath: null },
  { path: "src/main/java/Removed.java", kind: "deleted", oldPath: null },
];

function iconOf(label: string): string | null {
  return screen.getByText(label).previousElementSibling?.getAttribute("data-testid") ?? null;
}

describe("Git Log changed-files icons", () => {
  beforeEach(() => {
    useVcs.setState({
      root: "/repo",
      repo: "/repo",
      roots: ["/repo"],
      kinds: {},
      available: true,
      branchesLoaded: true,
    });
    useGitLog.setState({ commits: [commit], selected: commit.id, selection: [commit.id], filters: emptyFilters() });
    useLogOptions.setState({ ...DEFAULT_LOG_OPTIONS });
    useProject.setState({
      project: { name: "p", root: "/repo", trusted: true, isGit: true, settings: {} } as never,
      settings: {} as never,
    });
    useProjectRoots.setState({ root: "/repo", detected: [], attached: [] });
    useBuildPresentation.setState({ modules: new Map(), spring: false });
    mocks.presentations.mockReset();
    mocks.vcsCommitFiles.mockReset().mockResolvedValue({ status: "ok", data: files });
    mocks.vcsCommitsChanges.mockReset();
    mocks.vcsDiffRevisions.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("shows the working-tree declaration icon for Java files in the Git Log changes tree", async () => {
    mocks.presentations.mockResolvedValue({
      status: "ok",
      data: [
        {
          path: "/repo/src/main/java/Order.java",
          presentation: { kind: "class", springBoot: false, runnable: false, deprecated: false },
        },
      ],
    });

    render(<CommitDetails commits={[commit]} />);
    expect(await screen.findByTestId("icon-class")).toBeInTheDocument();
    expect(iconOf("Order.java")).toBe("icon-class");
    expect(iconOf("Removed.java")).toBe("icon-file-java");
    expect(mocks.presentations.mock.calls.flatMap(([paths]) => paths).sort()).toEqual([
      "/repo/src/main/java/Order.java",
    ]);
  });

  it("keeps the extension icon until the presentation answers and when none exists", async () => {
    mocks.presentations.mockResolvedValue({ status: "ok", data: [] });

    render(<CommitDetails commits={[commit]} />);
    await vi.waitFor(() => expect(mocks.presentations).toHaveBeenCalled());
    expect(iconOf("Order.java")).toBe("icon-file-java");
  });
});

import type { Commit } from "@/bindings";
import { render, screen, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  presentations: vi.fn(),
  buildModel: vi.fn(),
  commitFiles: vi.fn(),
}));

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      jvmFilePresentations: mocks.presentations,
      buildModel: mocks.buildModel,
      vcsCommitFiles: (repo: unknown, id: string) => mocks.commitFiles(repo, id),
      vcsTags: () => Promise.resolve({ status: "ok" as const, data: [] }),
      vcsLog: () => Promise.resolve({ status: "ok" as const, data: [] }),
      vcsConfigGet: () => Promise.resolve({ status: "ok" as const, data: null }),
    },
  };
});

vi.mock("@/ui/icons", async (original) => ({
  ...(await original<typeof import("@/ui/icons")>()),
  Icon: ({ name }: { name: string }) => <span data-testid={`icon-${name}`} />,
}));

vi.mock("../DiffEditor", () => ({ DiffEditor: () => <div /> }));

import { useProject } from "@/platform/project";
import { useBuildPresentation } from "@/platform/projectPresentation";
import { useProjectRoots } from "@/platform/projectRoots";
import { CommitDetails } from "../log/CommitDetails";
import { DEFAULT_LOG_OPTIONS, useLogOptions } from "../logOptions";
import { emptyFilters, useGitLog } from "../logStore";
import { useVcs } from "../store";

const ROOT = "/p";

const commit: Commit = {
  id: "c".repeat(40),
  shortId: "c".repeat(8),
  parents: ["p".repeat(40)],
  author: "A",
  email: "a@example.test",
  timeMs: 0,
  summary: "Change",
  message: "Change",
  refs: [],
};

function iconOf(label: string): string | null {
  return screen.getByText(label).previousElementSibling?.getAttribute("data-testid") ?? null;
}

beforeEach(() => {
  localStorage.clear();
  mocks.presentations.mockReset().mockResolvedValue({ status: "ok", data: [] });
  mocks.buildModel.mockReset().mockResolvedValue({ status: "ok", data: { maven: null, gradle: [] } });
  mocks.commitFiles.mockReset();
  useProject.setState({
    project: { name: "p", root: ROOT, trusted: true, isGit: true, settings: {} } as never,
    settings: {} as never,
  });
  useProjectRoots.setState({ root: ROOT, detected: [], attached: [] });
  useBuildPresentation.setState({ modules: new Map(), spring: false });
  useVcs.setState({ root: ROOT, repo: ROOT, roots: [ROOT], available: true, branchesLoaded: true });
  useGitLog.setState({ commits: [commit], selected: commit.id, selection: [commit.id], filters: emptyFilters() });
  useLogOptions.setState({ ...DEFAULT_LOG_OPTIONS });
});

afterEach(() => {
  cleanup();
});

describe("Git Log changed-file icons", () => {
  it("shows declaration icons for files still on disk and file-type icons for deleted ones", async () => {
    mocks.commitFiles.mockResolvedValue({
      status: "ok",
      data: [
        { path: "src/main/java/Order.java", kind: "modified", oldPath: null },
        { path: "src/main/java/Removed.java", kind: "deleted", oldPath: null },
      ],
    });
    mocks.presentations.mockResolvedValue({
      status: "ok",
      data: [
        {
          path: `${ROOT}/src/main/java/Order.java`,
          presentation: { kind: "class", springBoot: false, runnable: false, deprecated: false },
        },
      ],
    });

    render(<CommitDetails commits={[commit]} />);
    await vi.waitFor(() => expect(screen.getByText("Order.java")).toBeInTheDocument());
    expect(await screen.findByTestId("icon-class")).toBeInTheDocument();
    expect(iconOf("Order.java")).toBe("icon-class");
    expect(iconOf("Removed.java")).toBe("icon-file-java");
    // Deleted files are never sent to the presentation backend.
    expect(mocks.presentations.mock.calls.flatMap(([paths]) => paths)).toEqual([`${ROOT}/src/main/java/Order.java`]);
  });

  it("keeps the file-type icon when the file is gone from the working tree", async () => {
    mocks.commitFiles.mockResolvedValue({
      status: "ok",
      data: [{ path: "src/main/java/Gone.java", kind: "modified", oldPath: null }],
    });

    render(<CommitDetails commits={[commit]} />);
    await vi.waitFor(() => expect(screen.getByText("Gone.java")).toBeInTheDocument());
    // No presentation result: the file no longer exists, so the coffee cup stays.
    expect(iconOf("Gone.java")).toBe("icon-file-java");
  });
});

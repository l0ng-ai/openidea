import type { ChangedFile, Commit } from "@/bindings";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const vcsCommitFiles = vi.fn();
const vcsCommitsChanges = vi.fn();
const vcsDiffRevisions = vi.fn();
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsCommitFiles: (repo: unknown, id: string) => vcsCommitFiles(repo, id),
      vcsCommitsChanges: (repo: unknown, ids: string[]) => vcsCommitsChanges(repo, ids),
      vcsDiffRevisions: (...args: unknown[]) => vcsDiffRevisions(...args),
      vcsTags: () => ok([]),
      vcsLog: () => ok([]),
      vcsConfigGet: () => ok(null),
    },
  };
});

import styles from "../GitLog.module.css";
import { CommitDetails } from "../log/CommitDetails";
import { DEFAULT_LOG_OPTIONS, useLogOptions } from "../logOptions";
import { emptyFilters, useGitLog } from "../logStore";
import { commitKey } from "../multiRoot";
import { useVcs } from "../store";

const commit: Commit = {
  id: "c".repeat(40),
  shortId: "c".repeat(8),
  parents: ["p".repeat(40)],
  author: "A",
  email: "a@example.com",
  timeMs: 0,
  summary: "Change",
  message: "Change",
  refs: [],
};

const files: ChangedFile[] = [
  { path: "src/a.ts", kind: "modified", oldPath: null },
  { path: "lib/b.ts", kind: "modified", oldPath: null },
  { path: "lib/deep/c.ts", kind: "modified", oldPath: null },
];

beforeEach(() => {
  useVcs.setState({ root: "/repo", repo: "/repo", roots: ["/repo"], kinds: {}, available: true, branchesLoaded: true });
  useGitLog.setState({ commits: [commit], selected: commit.id, selection: [commit.id], filters: emptyFilters() });
  useLogOptions.setState({ ...DEFAULT_LOG_OPTIONS });
  vcsCommitFiles.mockReset().mockResolvedValue({ status: "ok", data: files });
  vcsCommitsChanges.mockReset();
  vcsDiffRevisions.mockReset();
});

const treeRows = () => screen.getAllByRole("treeitem").map((r) => r.textContent ?? "");

describe("changed-files root node", () => {
  it("wraps the changed files in one root node labelled with the total", async () => {
    render(<CommitDetails commits={[commit]} />);
    await vi.waitFor(() => expect(treeRows().length).toBeGreaterThan(0));
    const rows = treeRows();
    expect(rows[0]).toContain("3 files");
    // The tree's roots are the single root node, and the toolbar no longer repeats the count.
    expect(rows[0]).not.toContain(".ts");
    expect(document.querySelector(`.${styles.detailsCount}`)).toBeNull();
  });

  it("selecting the root selects every change under it", async () => {
    render(<CommitDetails commits={[commit]} />);
    await vi.waitFor(() => expect(treeRows()[0]).toContain("3 files"));
    fireEvent.click(screen.getAllByRole("treeitem")[0]!);
    expect(treeRows().filter((r) => r.includes(".ts")).length).toBe(3);
  });

  it("keeps merge parent label nodes under the root and sums their counts", async () => {
    const merge = {
      ...commit,
      id: "m".repeat(40),
      shortId: "m".repeat(8),
      parents: ["p1".padEnd(40, "0"), "p2".padEnd(40, "0")],
    };
    vcsCommitFiles.mockReset();
    vcsDiffRevisions.mockImplementation(async (_repo: unknown, from: string) => ({
      status: "ok" as const,
      data: [
        { path: "src/both.ts", kind: "modified" as const, oldPath: null, before: from, after: merge.id },
        {
          path: `src/only-${from.slice(0, 2)}.ts`,
          kind: "modified" as const,
          oldPath: null,
          before: from,
          after: merge.id,
        },
      ],
    }));
    useGitLog.setState({ commits: [merge], selected: commitKey(merge), selection: [commitKey(merge)] });
    useLogOptions.setState({ ...DEFAULT_LOG_OPTIONS, changesFromParents: true });
    render(<CommitDetails commits={[merge]} />);
    await vi.waitFor(() => expect(treeRows().length).toBeGreaterThan(0));
    const rows = treeRows();
    // 1 shared + 2 + 2 = 5 files in the root; the parent labels sit below it.
    expect(rows[0]).toContain("5 files");
    expect(rows.findIndex((r) => r.includes("Changes to"))).toBeGreaterThan(0);
  });
});

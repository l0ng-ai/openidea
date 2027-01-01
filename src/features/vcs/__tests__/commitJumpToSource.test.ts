import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FileStatus } from "@/bindings";
import { useProject } from "@/platform/project";
import type { ChangeNode } from "../changes";
import { jumpTargetsFor } from "../CommitView";

const file = (path: string, unstaged: FileStatus["unstaged"] = "modified"): FileStatus => ({
  path,
  relPath: path.replace(/^\/repo\//, ""),
  staged: null,
  unstaged,
  renamedFrom: null,
});

const stagingArea = (on: boolean) =>
  useProject.setState({
    settings: { vcs: { git: { stagingArea: on }, commit: { nonModal: true } } } as never,
  });

describe("jumpTargetsFor (#10137)", () => {
  beforeEach(() => stagingArea(true));
  afterEach(() => useProject.setState({ settings: null }));

  it("collects on-disk files from group, repo, dir, and multi-selected file nodes without duplicates", () => {
    const a = file("/repo/src/a.ts");
    const b = file("/repo/src/b.ts");
    const del = file("/repo/src/deleted.ts", "deleted");
    const repoNode: ChangeNode = {
      key: "repo:/repo",
      type: "dir",
      group: "changes",
      label: "repo",
      files: [a, b, del],
    };
    const dirNode: ChangeNode = {
      key: "dir:/repo/src",
      type: "dir",
      group: "changes",
      label: "src",
      files: [a, b],
    };
    const fileNode: ChangeNode = {
      key: "file:/repo/src/b.ts",
      type: "file",
      group: "changes",
      label: "b.ts",
      path: "/repo/src/b.ts",
      kind: "modified",
      files: [b],
    };
    expect(jumpTargetsFor([repoNode])).toEqual([
      { path: "/repo/src/a.ts", staged: false },
      { path: "/repo/src/b.ts", staged: false },
    ]);
    expect(jumpTargetsFor([dirNode, fileNode])).toEqual([
      { path: "/repo/src/a.ts", staged: false },
      { path: "/repo/src/b.ts", staged: false },
    ]);
  });

  it("marks staged nodes so Jump to Source opens their staged version", () => {
    const a: FileStatus = {
      path: "/repo/a.ts",
      relPath: "a.ts",
      staged: "modified",
      unstaged: null,
      renamedFrom: null,
    };
    const stagedGroup: ChangeNode = {
      key: "g:staged",
      type: "group",
      group: "staged",
      label: "Staged",
      files: [a],
    };
    expect(jumpTargetsFor([stagedGroup])).toEqual([{ path: "/repo/a.ts", staged: true }]);
  });

  describe("grouped by staging state without the staging area", () => {
    beforeEach(() => stagingArea(false));

    const row = (group: "staged" | "unstaged", status: FileStatus): ChangeNode => ({
      key: `${group}:${status.path}`,
      type: "file",
      group,
      label: status.relPath,
      path: status.path,
      kind: status[group]!,
      files: [status],
    });

    it("opens the source file of a Staged Changes row", () => {
      const a = { ...file("/repo/a.ts"), staged: "modified", unstaged: null } as FileStatus;
      expect(jumpTargetsFor([row("staged", a)])).toEqual([{ path: "/repo/a.ts", staged: false }]);
    });

    it("opens a partially staged file once when both of its rows are selected", () => {
      const a = { ...file("/repo/a.ts"), staged: "modified" } as FileStatus;
      expect(jumpTargetsFor([row("staged", a), row("unstaged", a)])).toEqual([{ path: "/repo/a.ts", staged: false }]);
    });

    it("has nothing to open for a staged file deleted from disk", () => {
      const a = { ...file("/repo/a.ts", "deleted"), staged: "modified" } as FileStatus;
      expect(jumpTargetsFor([row("staged", a)])).toEqual([]);
    });
  });
});

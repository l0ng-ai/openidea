/**
 * Issue #7433: the active changelist stands out in the Commit tool window as in IDEA
 * (ChangesBrowserChangeListNode): its name is bold and it comes first, the other lists
 * follow by name, and Unversioned Files stays after them.
 */
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, call: vi.fn(async () => null) };
});

vi.mock("../DiffEditor", () => ({ DiffEditor: () => <div /> }));

import type { ChangelistState } from "@/bindings";
import { buildChangeTree } from "../changes";
import { ChangesTree } from "../CommitView";
import { useChangelists } from "../changelists";
import { useCommit } from "../commitStore";
import { useVcs } from "../store";

const change = (path: string, unstaged: "modified" | "untracked" = "modified") => ({
  path,
  relPath: path.replace(/^\/p\//, ""),
  staged: null,
  unstaged,
  renamedFrom: null,
});

const status = [change("/p/a.ts"), change("/p/b.ts"), change("/p/c.ts"), change("/p/new.txt", "untracked")];

// The active list was created last; the default list keeps its id but is not active.
const lists: ChangelistState = {
  lists: [
    { id: "default", name: "Default Changelist", comment: "" },
    { id: "skip", name: "不提交", comment: "" },
    { id: "list10", name: "Task 10", comment: "" },
    { id: "list9", name: "task 9", comment: "" },
    { id: "work", name: "更改", comment: "" },
  ],
  active: "work",
  files: { "a.ts": "default", "b.ts": "skip", "c.ts": "work" },
};

const groupLabels = (nodes: ReturnType<typeof buildChangeTree>) => nodes.map((n) => n.label);

describe("the active changelist", () => {
  it("comes first, the other lists follow by name, Unversioned Files last", () => {
    expect(groupLabels(buildChangeTree(status, "/p", false, lists))).toEqual([
      "更改",
      "Default Changelist",
      "task 9",
      "Task 10",
      "不提交",
      "Unversioned Files",
    ]);
  });

  describe("in the Commit tool window", () => {
    beforeEach(() => {
      localStorage.clear();
      useCommit.setState({ groupByDir: false, checks: new Map(), selection: [] });
      useChangelists.setState({ state: lists });
      useVcs.setState({ root: "/p", repo: "/p", roots: ["/p"], heads: {}, status });
    });

    it("is the only list drawn bold", () => {
      render(<ChangesTree mode="commit" />);
      const bold = (name: string) => screen.getByText(name, { exact: true }).className.includes("activeList");
      expect(bold("更改")).toBe(true);
      for (const name of ["Default Changelist", "不提交", "task 9", "Task 10", "Unversioned Files"]) {
        expect(bold(name), name).toBe(false);
      }
    });
  });
});

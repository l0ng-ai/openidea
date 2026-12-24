import { beforeEach, describe, expect, it, vi } from "vitest";

const commit = vi.hoisted(() => vi.fn());

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    isTauri: () => false,
    call: async (p: Promise<{ status: "ok"; data: unknown }>) => (await p).data,
    commands: {
      ...real.commands,
      vcsCommit: commit.mockImplementation(() => ok("commit1")),
      vcsConfigGet: () => ok("configured"),
    },
  };
});

import type { FileStatus } from "@/bindings";
import { commitChanges } from "../changeOps";
import { useCommit } from "../commitStore";
import * as vcsOps from "../ops";
import { useVcs } from "../store";

const a: FileStatus = { path: "/p/a.ts", relPath: "a.ts", staged: null, unstaged: "modified", renamedFrom: null };
const b: FileStatus = { path: "/p/b.ts", relPath: "b.ts", staged: null, unstaged: "modified", renamedFrom: null };

describe("a change that appears while Commit runs (#13189)", () => {
  let written: Set<string>;

  beforeEach(() => {
    localStorage.clear();
    commit.mockClear();
    written = new Set();
    vi.spyOn(vcsOps, "saveAll").mockImplementation(async () => {
      // Commit saves; the status read after it shows the change another program made meanwhile.
      useVcs.setState({ status: [a, b] });
      return written;
    });
    useVcs.setState({
      available: false,
      root: "/p",
      repo: "/p",
      roots: ["/p"],
      status: [a],
      branch: null,
      operations: {},
    });
    useCommit.setState({ message: "Fix it", amend: false, checks: new Map(), checkResult: null });
  });

  it("leaves a file another program changed out of the commit", async () => {
    expect(await commitChanges()).toEqual([{ repo: "/p", id: "commit1" }]);
    expect(commit.mock.calls[0]?.[2].stage).toEqual([a.path]);
    // It stays in the list for the next commit, without an exclusion to keep it hidden.
    expect(useCommit.getState().checks.has(b.path)).toBe(false);
  });

  it("takes a file Commit's own save wrote into the commit", async () => {
    // The user typed in a file with no status entry yet; Commit saved it before committing.
    written.add(b.path);
    expect(await commitChanges()).toEqual([{ repo: "/p", id: "commit1" }]);
    expect(commit.mock.calls[0]?.[2].stage).toEqual([a.path, b.path]);
  });
});

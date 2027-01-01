import type { AgentChange, AgentTask } from "@/bindings";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildRollbackOverlapWarning,
  changesOverlapRollbackPaths,
  collectOverlappingSiblingTasks,
  quotedTaskName,
  sameCheckout,
  type RollbackSiblingTask,
} from "./rollbackOverlap";

const makeTask = (overrides: Partial<AgentTask> & Pick<AgentTask, "id">): RollbackSiblingTask => ({
  id: overrides.id,
  cwd: overrides.cwd ?? "/repo",
  title: overrides.title ?? overrides.id,
  automation: overrides.automation ?? null,
});

const makeChange = (relPath: string, oldPath: string | null = null): AgentChange => ({
  path: `/repo/${relPath}`,
  relPath,
  kind: "modified",
  added: 1,
  removed: 0,
  oldPath,
  repo: null,
});

beforeEach(() => {
  vi.resetAllMocks();
});

describe("sameCheckout and path overlap", () => {
  it("treats same cwd as one checkout and different cwd worktrees as separate", () => {
    expect(sameCheckout({ cwd: "/repo" }, { cwd: "/repo" })).toBe(true);
    expect(sameCheckout({ cwd: "/repo" }, { cwd: "/repo-wt" })).toBe(false);
  });

  it("matches relPath and rename oldPath against the rollback set", () => {
    expect(changesOverlapRollbackPaths([makeChange("src/new.ts", "src/old.ts")], ["src/old.ts"])).toBe(true);
    expect(changesOverlapRollbackPaths([makeChange("src/other.ts")], ["src/miss.ts"])).toBe(false);
  });
});

describe("buildRollbackOverlapWarning", () => {
  const one = [{ title: "Alpha", automation: null }];
  const two = [
    { title: "Alpha", automation: null },
    { title: "Beta", automation: null },
  ];

  it("covers four copy variants for one vs several tasks and files", () => {
    expect(buildRollbackOverlapWarning(one, 1)).toBe(
      "“Alpha” also changed this file. Rolling back loses that task's edits too.",
    );
    expect(buildRollbackOverlapWarning(one, 2)).toBe(
      "“Alpha” also changed one or more of these files. Rolling back loses that task's edits too.",
    );
    expect(buildRollbackOverlapWarning(two, 1)).toBe(
      "“Alpha”, “Beta” also changed this file. Rolling back loses those tasks' edits too.",
    );
    expect(buildRollbackOverlapWarning(two, 3)).toBe(
      "“Alpha”, “Beta” also changed one or more of these files. Rolling back loses those tasks' edits too.",
    );
  });

  it("returns null when no overlapping tasks", () => {
    expect(buildRollbackOverlapWarning([], 1)).toBeNull();
  });

  it("quotes display titles like the remove-group dialog", () => {
    expect(quotedTaskName({ title: "Fix API", automation: null })).toBe("“Fix API”");
  });
});

describe("collectOverlappingSiblingTasks", () => {
  const current = makeTask({ id: "A", title: "Current", cwd: "/repo" });

  it("names a same-checkout sibling that changed the same file, not a worktree sibling", async () => {
    const local = makeTask({ id: "B", title: "Local peer", cwd: "/repo" });
    const worktree = makeTask({ id: "C", title: "Worktree peer", cwd: "/repo-wt" });
    const load = vi.fn(async (id: string) => {
      if (id === "B") return [makeChange("shared.ts")];
      if (id === "C") return [makeChange("shared.ts")];
      return [];
    });
    const result = await collectOverlappingSiblingTasks(current, ["shared.ts"], [local, worktree], load);
    expect(result.map((t) => t.id)).toEqual(["B"]);
    expect(load).toHaveBeenCalledWith("B");
    expect(load).not.toHaveBeenCalledWith("C");
  });

  it("ignores siblings that changed different files in the same checkout", async () => {
    const other = makeTask({ id: "B", cwd: "/repo" });
    const load = vi.fn(async () => [makeChange("only-b.ts")]);
    const result = await collectOverlappingSiblingTasks(current, ["only-a.ts"], [other], load);
    expect(result).toEqual([]);
  });

  it("includes archived and fork-style same-cwd tasks and never names the current task", async () => {
    const archived = makeTask({ id: "B", title: "Archived", cwd: "/repo", status: "archived" } as Partial<AgentTask> & {
      id: string;
    });
    const fork = makeTask({ id: "C", title: "Fork copy", cwd: "/repo" });
    const load = vi.fn(async (id: string) => (id === "C" ? [makeChange("x.ts")] : [makeChange("y.ts")]));
    const result = await collectOverlappingSiblingTasks(current, ["x.ts"], [current, archived, fork], load);
    expect(result.map((t) => t.id)).toEqual(["C"]);
  });

  it("treats a sibling as overlapping when its change list cannot be loaded", async () => {
    const flaky = makeTask({ id: "B", title: "Flaky", cwd: "/repo" });
    const load = vi.fn(async (id: string) => {
      if (id === "B") throw new Error("offline");
      return [];
    });
    const result = await collectOverlappingSiblingTasks(current, ["any.ts"], [flaky], load);
    expect(result.map((t) => t.id)).toEqual(["B"]);
  });

  it("collects two overlapping siblings for last-turn style single-file rollback", async () => {
    const b = makeTask({ id: "B", title: "B", cwd: "/repo" });
    const c = makeTask({ id: "C", title: "C", cwd: "/repo" });
    const load = vi.fn(async () => [makeChange("turn.ts")]);
    const result = await collectOverlappingSiblingTasks(current, ["turn.ts"], [b, c], load);
    expect(result.map((t) => t.id)).toEqual(["B", "C"]);
  });
});

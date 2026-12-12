import { describe, expect, it } from "vitest";
import type { AgentStatus, AgentTask } from "@/bindings";
import { attentionRank, dedupeTasks, moveSelection, switcherRows, type SwitcherTask } from "./taskSwitcherModel";

function task(id: string, status: AgentStatus, updatedMs: number, extra: Partial<AgentTask> = {}): AgentTask {
  return {
    id,
    title: `Task ${id}`,
    provider: "claude",
    model: null,
    status,
    isolation: "worktree",
    cwd: `/w/${id}`,
    branch: `agent/${id}`,
    base: "main",
    baseCommit: "abc",
    error: null,
    createdMs: updatedMs - 1000,
    updatedMs,
    config: [],
    commands: [],
    usage: null,
    queue: [],
    ...extra,
  };
}

const row = (task: AgentTask, extra: Partial<SwitcherTask> = {}): SwitcherTask => ({
  task,
  local: true,
  remote: false,
  windowLabel: null,
  unread: false,
  ...extra,
});

describe("switcher rows", () => {
  it("orders needs-input first, then running, then starting, then the rest", () => {
    const rows = switcherRows(
      [
        row(task("done", "ready", 100)),
        row(task("starting", "starting", 400)),
        row(task("running", "running", 200)),
        row(task("waiting", "needsInput", 300)),
      ],
      "",
    );
    expect(rows.map((r) => r.task.id)).toEqual(["waiting", "running", "starting", "done"]);
  });

  it("ranks failed, interrupted and network-blocked tasks with the needs-input group", () => {
    const ok = attentionRank(task("ok", "ready", 0));
    expect(attentionRank(task("f", "failed", 0))).toBeLessThan(ok);
    expect(attentionRank(task("i", "ready", 0, { interrupted: { reason: "quit", atMs: null } }))).toBeLessThan(ok);
    expect(attentionRank(task("n", "running", 0, { retry: { deadlineMs: 1, kind: "network" } as never }))).toBeLessThan(
      ok,
    );
  });

  it("prefers unread tasks within a group, then the most recently updated", () => {
    const rows = switcherRows(
      [
        row(task("read", "ready", 500)),
        row(task("fresh", "ready", 100), { unread: true }),
        row(task("old", "ready", 200)),
      ],
      "",
    );
    expect(rows.map((r) => r.task.id)).toEqual(["fresh", "read", "old"]);
  });

  it("filters by title, branch and provider and drops archived tasks", () => {
    const tasks = [
      row(task("fix", "running", 100)),
      row(
        task("docs", "ready", 100, {
          title: "Write the docs",
          provider: "codex",
        }),
      ),
      row(task("gone", "archived", 100)),
    ];
    expect(switcherRows(tasks, "docs").map((r) => r.task.id)).toEqual(["docs"]);
    expect(switcherRows(tasks, "codex").map((r) => r.task.id)).toEqual(["docs"]);
    expect(switcherRows(tasks, "agent/fix").map((r) => r.task.id)).toEqual(["fix"]);
    expect(switcherRows(tasks, "").map((r) => r.task.id)).toEqual(["fix", "docs"]);
  });

  it("caps the row count", () => {
    const many = Array.from({ length: 80 }, (_, i) => row(task(`t${i}`, "running", i)));
    expect(switcherRows(many, "", 10)).toHaveLength(10);
  });
});

describe("keyboard selection", () => {
  it("moves and wraps, and -1 starts at the first or last row", () => {
    expect(moveSelection(-1, 3, 1)).toBe(0);
    expect(moveSelection(-1, 3, -1)).toBe(2);
    expect(moveSelection(0, 3, 1)).toBe(1);
    expect(moveSelection(2, 3, 1)).toBe(0);
    expect(moveSelection(0, 3, -1)).toBe(2);
    expect(moveSelection(0, 0, 1)).toBe(-1);
  });
});

describe("dedupe", () => {
  it("keeps the first occurrence by id", () => {
    const a = task("same", "running", 100);
    const b = { ...a, status: "ready" as AgentStatus, updatedMs: 200 };
    expect(dedupeTasks([a, b]).map((t) => t.status)).toEqual(["running"]);
  });
});

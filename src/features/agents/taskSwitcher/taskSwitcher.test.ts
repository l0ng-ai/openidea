import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { registerActions } from "@/platform/actions";
import { taskActions } from "../taskActions";
import { showTaskSwitcher, useTaskSwitcher, allAgentTasks } from "./switcherStore";
import { openTaskInWorktreeWindow, worktreeRootOf } from "./worktreeWindow";
import { commands } from "@/platform/ipc";
import type { AgentTask } from "@/bindings";
import * as windows from "@/features/app/windows";
import { useAgents } from "../store";

vi.mock("@/features/app/windows", () => ({ openProjectInWindow: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: { agentAllTasks: vi.fn() },
}));

function task(id: string, extra: Partial<AgentTask> = {}): AgentTask {
  return {
    id,
    title: `Task ${id}`,
    provider: "claude",
    model: null,
    status: "running",
    isolation: "worktree",
    cwd: `/repo/x.worktrees/${id}`,
    branch: `agent/${id}`,
    base: "main",
    baseCommit: "abc",
    error: null,
    createdMs: 1,
    updatedMs: 1,
    config: [],
    commands: [],
    usage: null,
    queue: [],
    ...extra,
  };
}

describe("task switcher actions", () => {
  let dispose: () => void;
  beforeEach(() => {
    vi.clearAllMocks();
    useTaskSwitcher.setState({ open: false });
    useAgents.setState({ tasks: new Map([["fix", task("fix")]]) });
    dispose = registerActions(taskActions);
  });
  afterEach(() => dispose());

  it("registers agents.taskSwitcher, opening the overlay", async () => {
    const action = taskActions.find((a) => a.id === "agents.taskSwitcher");
    expect(action?.title).toBe("Task Switcher");
    expect(action?.hidden).toBeFalsy();
    await action!.run({} as never);
    expect(useTaskSwitcher.getState().open).toBe(true);
    showTaskSwitcher();
    useTaskSwitcher.setState({ open: false });
  });

  it("registers agents.openTaskInWorktreeWindow, opening the worktree root bound to the task", async () => {
    const action = taskActions.find((a) => a.id === "agents.openTaskInWorktreeWindow");
    expect(action?.title).toBe("Open Worktree in New Window");
    await action!.run({ arg: "fix" } as never);
    expect(windows.openProjectInWindow).toHaveBeenCalledWith("/repo/x.worktrees/fix", true, [], "fix");
  });
});

describe("worktree window helper", () => {
  it("uses the worktree root only for worktree-isolated tasks", () => {
    expect(worktreeRootOf(task("a"))).toBe("/repo/x.worktrees/a");
    expect(worktreeRootOf(task("b", { isolation: "local", cwd: "/repo" }))).toBeNull();
  });

  it("notifies instead of throwing when the window cannot open", async () => {
    vi.mocked(windows.openProjectInWindow).mockRejectedValueOnce(new Error("no display"));
    await expect(openTaskInWorktreeWindow(task("c"))).resolves.toBeUndefined();
  });
});

describe("allAgentTasks defensive fallbacks", () => {
  it("returns an empty list when the command rejects", async () => {
    vi.mocked(commands.agentAllTasks).mockRejectedValueOnce(new Error("ipc down"));
    await expect(allAgentTasks()).resolves.toEqual([]);
  });
});

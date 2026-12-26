import { afterEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { commands } from "@/platform/ipc";
import { jumpToTask } from "./jump";
import { useAgents } from "../store";
import type { AgentTask } from "@/bindings";

const exec = vi.hoisted(() => ({ action: vi.fn(), openProject: vi.fn(), select: vi.fn() }));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: exec.action,
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  call: exec.select,
  commands: {
    windowGroupSelect: () => Promise.resolve({ status: "ok", data: null }) as never,
  },
}));
vi.mock("@/platform/windowGroups", async (original) => ({
  ...(await original<typeof import("@/platform/windowGroups")>()),
  useWindowGroup: {
    getState: () => ({ tabs: [{ label: "win", name: "win", root: "/other/project", current: false }] }),
  },
}));
vi.mock("@/platform/project", async (original) => ({
  ...(await original<typeof import("@/platform/project")>()),
  openProject: exec.openProject,
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  toolWindowService: () => ({ show: () => {} }),
  notifications: () => ({ notify: () => {} }),
}));

const task = (overrides: Partial<AgentTask> = {}): AgentTask =>
  ({
    id: "t1",
    title: "Task",
    provider: "claude",
    cwd: "/other/project",
    projectRoot: "/other/project",
    isolation: "local",
    status: "running",
    ...overrides,
  }) as AgentTask;

const row = (overrides: Record<string, unknown> = {}) =>
  ({ task: task(), local: false, remote: true, windowLabel: null, unread: false, ...overrides }) as Parameters<
    typeof jumpToTask
  >[0];

describe("jumpToTask", () => {
  afterEach(() => {
    vi.clearAllMocks();
    useProject.setState({ settings: undefined, project: null });
  });

  it("opens a local task here regardless of mode", () => {
    for (const click of ["window", "project"] as const) {
      useProject.setState({ settings: { agents: { navigation: { click } } } as never });
      jumpToTask(row({ local: true, remote: false }));
      expect(exec.action).toHaveBeenCalledWith("agents.openTask", "t1");
    }
    expect(exec.openProject).not.toHaveBeenCalled();
  });

  it("focuses the window in window mode", () => {
    useProject.setState({ settings: { agents: { navigation: { click: "window" } } } as never });
    jumpToTask(row({ windowLabel: "win" }));
    expect(exec.openProject).not.toHaveBeenCalled();
    expect(exec.select).toHaveBeenCalledWith(commands.windowGroupSelect("win"));
  });

  it("switches this window's project in project mode", async () => {
    useProject.setState({ settings: { agents: { navigation: { click: "project" } } } as never });
    jumpToTask(row());
    await vi.waitFor(() => expect(exec.openProject).toHaveBeenCalledWith("/other/project"));
    expect(exec.action).not.toHaveBeenCalledWith("agents.openTaskInWorktreeWindow", "t1");
  });

  it("prefers the original project root over the worktree in project mode", async () => {
    useProject.setState({ settings: { agents: { navigation: { click: "project" } } } as never });
    jumpToTask(row({ task: task({ projectRoot: "/parent", cwd: "/parent/.worktrees/t1", isolation: "worktree" }) }));
    await vi.waitFor(() => expect(exec.openProject).toHaveBeenCalledWith("/parent"));
  });

  it("an invalid navigation value falls back to window mode", () => {
    useProject.setState({ settings: { agents: { navigation: { click: "nonsense" } } } as never });
    jumpToTask(row());
    expect(exec.openProject).not.toHaveBeenCalled();
  });

  it("opens the chat once the switched project's store knows the task", async () => {
    useProject.setState({ settings: { agents: { navigation: { click: "project" } } } as never });
    exec.openProject.mockImplementation(async () => {
      useAgents.setState((s) => ({ tasks: new Map(s.tasks).set("t1", task()) }));
      return {} as never;
    });
    jumpToTask(row());
    await vi.waitFor(() => expect(exec.action).toHaveBeenCalledWith("agents.openTask", "t1"));
  });
});

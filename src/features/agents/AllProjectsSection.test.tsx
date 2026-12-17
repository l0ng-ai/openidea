import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import type { AgentTask } from "@/bindings";
import { registerActions } from "@/platform/actions";
import { taskActions } from "./taskActions";
import { useAgents } from "./store";
import { useProject } from "@/platform/project";
import { useWindowGroup } from "@/platform/windowGroups";
import { AllProjectsSection, decorateSwitcherTasks } from "./AllProjectsSection";
import { clearCrossTasksMirror } from "./crossTasks";
import * as jumpModule from "./taskSwitcher/jump";
import type { ProjectInfo } from "@/bindings";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = (_event: unknown) => {};
  },
}));

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    // The real `call` unwraps the command's `typedError` result; so does this mock.
    call: async <T,>(p: Promise<{ status: "ok"; data: T } | { status: "error" }>) => {
      const r = await p;
      if (r.status === "error") throw new Error("ipc error");
      return r.data;
    },
    commands: {
      agentAllTasks: vi.fn(() => Promise.resolve({ status: "ok", data: [] }) as never),
    },
  };
});

function task(id: string, extra: Partial<AgentTask> = {}): AgentTask {
  return {
    id,
    title: `Task ${id}`,
    provider: "claude",
    model: null,
    status: "ready",
    isolation: "local",
    cwd: "/project",
    branch: null,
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

describe("decorateSwitcherTasks", () => {
  it("dedupes by id with the local task winning", () => {
    const local = task("a", { title: "local a" });
    const remote = [task("a", { title: "remote a" }), task("b")];
    const rows = decorateSwitcherTasks([local], remote, "/project", new Map(), new Set());
    expect(rows.map((r) => r.task.title)).toEqual(["local a", "Task b"]);
    expect(rows[0]!.local).toBe(true);
    expect(rows[1]!.local).toBe(false);
  });

  it("marks remote tasks and resolves the window label of a known worktree root", () => {
    const rows = decorateSwitcherTasks(
      [],
      [task("w", { isolation: "worktree", cwd: "/repo/x.worktrees/w" })],
      "/project",
      new Map([["/repo/x.worktrees/w", "wt-window"]]),
      new Set(),
    );
    expect(rows[0]!.remote).toBe(true);
    expect(rows[0]!.windowLabel).toBe("wt-window");
  });

  it("merges the unread marks of both stores", () => {
    const rows = decorateSwitcherTasks(
      [],
      [task("u", { unread: true }), task("v")],
      "/project",
      new Map(),
      new Set(["v"]),
    );
    expect(rows.map((r) => r.unread)).toEqual([true, true]);
  });
});

describe("AllProjectsSection", () => {
  let dispose: () => void;
  beforeEach(() => {
    vi.clearAllMocks();
    clearCrossTasksMirror();
    vi.spyOn(jumpModule, "jumpToTask").mockImplementation(() => {});
    useProject.setState({ project: { root: "/project", name: "project", trusted: true, isGit: true } as ProjectInfo });
    useWindowGroup.setState({ tabs: [] });
    useAgents.setState({
      tasks: new Map([["one", task("one")]]),
      unread: new Set<string>(),
    });
    dispose = registerActions(taskActions);
  });
  afterEach(() => {
    dispose();
    vi.restoreAllMocks();
  });

  it("renders local and remote rows sorted with needsInput first", async () => {
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentAllTasks).mockResolvedValue({
      status: "ok",
      data: [
        task("remote-run", { status: "running", isolation: "worktree", cwd: "/other", branch: "agent/other" }),
        task("remote-input", { status: "needsInput", isolation: "worktree", cwd: "/other" }),
      ],
    } as never);
    render(<AllProjectsSection />);
    const list = await screen.findByRole("list", { name: "All projects" });
    const titles = within(list)
      .getAllByRole("button")
      .map((o) => o.getAttribute("title"));
    expect(titles).toEqual(["Task one", "Task remote-input", "Task remote-run"]);
    // Remote rows say which window holds them.
    expect(within(list).getAllByText("Another project").length).toBe(2);
  });

  it("groups rows by project with this window's project first", async () => {
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentAllTasks).mockResolvedValue({
      status: "ok",
      data: [
        task("zeta", { isolation: "worktree", cwd: "/proj/zeta" }),
        task("alpha", { isolation: "worktree", cwd: "/proj/alpha" }),
        task("other", { isolation: "worktree", cwd: "/proj/zeta" }),
      ],
    } as never);
    render(<AllProjectsSection />);
    const list = await screen.findByRole("list", { name: "All projects" });
    expect(
      within(list)
        .getAllByRole("button")
        .map((o) => o.getAttribute("title")),
    ).toEqual(["Task one", "Task alpha", "Task zeta", "Task other"]);
    expect(within(list).getAllByText("project").length).toBe(1);
    expect(within(list).getByText("alpha")).toBeTruthy();
    expect(within(list).getByText("zeta")).toBeTruthy();
  });

  it("scope=current keeps only this project's rows", async () => {
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentAllTasks).mockResolvedValue({
      status: "ok",
      data: [task("remote", { isolation: "worktree", cwd: "/other" })],
    } as never);
    useProject.setState({
      settings: { agents: { panel: { scope: "current" } } } as never,
    } as never);
    try {
      render(<AllProjectsSection />);
      const list = await screen.findByRole("list", { name: "All projects" });
      expect(
        within(list)
          .getAllByRole("button")
          .map((o) => o.getAttribute("title")),
      ).toEqual(["Task one"]);
    } finally {
      // Later tests must see the default scope=all again.
      useProject.setState({ settings: undefined } as never);
    }
  });

  it("tones the status word of a needs-input task with warning", async () => {
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentAllTasks).mockResolvedValue({
      status: "ok",
      data: [task("remote-input", { status: "needsInput", isolation: "worktree", cwd: "/other" })],
    } as never);
    render(<AllProjectsSection />);
    const list = await screen.findByRole("list", { name: "All projects" });
    const status = within(list).getByText("Needs input");
    expect(status.getAttribute("data-tone")).toBe("warning");
  });

  it("shows a warned status word instead of the spinner for a network-blocked task", async () => {
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentAllTasks).mockResolvedValue({
      status: "ok",
      data: [
        task("remote-blocked", {
          status: "running",
          isolation: "worktree",
          cwd: "/other",
          retry: { deadlineMs: 1, kind: "network" } as never,
        }),
      ],
    } as never);
    render(<AllProjectsSection />);
    const list = await screen.findByRole("list", { name: "All projects" });
    const status = within(list).getByText("Waiting for network");
    expect(status.getAttribute("data-tone")).toBe("warning");
    expect(within(list).queryByRole("status", { name: "Running" })).toBeNull();
  });

  it("shows a warned status word for an interrupted task", async () => {
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentAllTasks).mockResolvedValue({
      status: "ok",
      data: [
        task("remote-interrupted", {
          status: "ready",
          isolation: "worktree",
          cwd: "/other",
          interrupted: { reason: "quit", atMs: null },
        }),
      ],
    } as never);
    render(<AllProjectsSection />);
    const list = await screen.findByRole("list", { name: "All projects" });
    const status = within(list).getByText("Interrupted");
    expect(status.getAttribute("data-tone")).toBe("warning");
  });

  it("leaves a plain running task with the spinner, no warned word", async () => {
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentAllTasks).mockResolvedValue({
      status: "ok",
      data: [task("remote-running", { status: "running", isolation: "worktree", cwd: "/other" })],
    } as never);
    render(<AllProjectsSection />);
    const list = await screen.findByRole("list", { name: "All projects" });
    expect(within(list).getByRole("status", { name: "Running" })).toBeTruthy();
    const warned = within(list).queryByText("Waiting for network");
    expect(warned?.getAttribute("data-tone") ?? null).toBeNull();
  });

  it("clicking a row jumps to its task", async () => {
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentAllTasks).mockResolvedValue({
      status: "ok",
      data: [task("remote", { isolation: "worktree", cwd: "/other" })],
    } as never);
    render(<AllProjectsSection />);
    fireEvent.click(await screen.findByText("Task remote"));
    expect(jumpModule.jumpToTask).toHaveBeenCalledTimes(1);
    expect(vi.mocked(jumpModule.jumpToTask).mock.calls[0]![0].task.id).toBe("remote");
  });

  it("hides the section when there are no tasks at all", async () => {
    useAgents.setState({ tasks: new Map() });
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentAllTasks).mockResolvedValue({ status: "ok", data: [] } as never);
    render(<AllProjectsSection />);
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("falls back to the local list when agentAllTasks rejects", async () => {
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentAllTasks).mockRejectedValue(new Error("ipc down"));
    render(<AllProjectsSection />);
    expect(await screen.findByRole("list", { name: "All projects" })).toBeTruthy();
    expect(screen.getByText("Task one")).toBeTruthy();
  });

  it("keyboard focus tracks the visible rows in scope=current", async () => {
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentAllTasks).mockResolvedValue({
      status: "ok",
      data: [task("remote", { isolation: "worktree", cwd: "/other" })],
    } as never);
    useProject.setState({
      settings: { agents: { panel: { scope: "current" } } } as never,
    } as never);
    try {
      render(<AllProjectsSection />);
      const list = await screen.findByRole("list", { name: "All projects" });
      const section = list.parentElement!;
      // Only this project's row is visible, so the first ArrowDown focuses it and Enter opens it.
      fireEvent.keyDown(section, { key: "ArrowDown" });
      const buttons = within(list).getAllByRole("button");
      expect(buttons[0]!.getAttribute("data-focused")).toBe("true");
      fireEvent.keyDown(section, { key: "Enter" });
      expect(jumpModule.jumpToTask).toHaveBeenCalled();
      expect(vi.mocked(jumpModule.jumpToTask).mock.calls[0]![0].task.id).toBe("one");
    } finally {
      useProject.setState({ settings: undefined } as never);
    }
  });

  it("Enter activates the focused row", async () => {
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentAllTasks).mockResolvedValue({ status: "ok", data: [] } as never);
    render(<AllProjectsSection />);
    const list = await screen.findByRole("list", { name: "All projects" });
    const section = list.parentElement!;
    fireEvent.keyDown(section, { key: "ArrowDown" });
    fireEvent.keyDown(section, { key: "Enter" });
    expect(jumpModule.jumpToTask).toHaveBeenCalled();
  });

  it("shows the context usage percent and working workers of a task", async () => {
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentAllTasks).mockResolvedValue({
      status: "ok",
      data: [
        task("busy", {
          status: "running",
          isolation: "worktree",
          cwd: "/other",
          usage: { used: 9000, size: 10000, cost: null },
          background: [
            { id: "s1", kind: "subagent", description: "worker", startedMs: null },
            { id: "b1", kind: "local_bash", description: "shell", startedMs: null },
          ],
        }),
      ],
    } as never);
    render(<AllProjectsSection />);
    const list = await screen.findByRole("list", { name: "All projects" });
    expect(within(list).getByText("90%")).toBeTruthy();
    expect(within(list).getByText("1")).toBeTruthy();
  });

  it("falls back to polling when agentSubscribeAll is missing", async () => {
    const { commands } = await import("@/platform/ipc");
    // No agentSubscribeAll in the mocked commands: the section still renders from snapshots.
    vi.mocked(commands.agentAllTasks).mockResolvedValue({
      status: "ok",
      data: [task("remote", { isolation: "worktree", cwd: "/other" })],
    } as never);
    render(<AllProjectsSection />);
    expect(await screen.findByText("Task remote")).toBeTruthy();
  });

  it("retries the live subscription after agentSubscribeAll fails", async () => {
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentAllTasks).mockResolvedValue({ status: "ok", data: [] } as never);
    const subscribe = vi.fn(() => Promise.resolve({ status: "error" }) as never);
    vi.mocked(commands).agentSubscribeAll = subscribe as never;
    const { unmount } = render(<AllProjectsSection />);
    await waitFor(() => expect(subscribe).toHaveBeenCalledTimes(1));
    // The failed subscription must reset the flag, so a remount retries it.
    unmount();
    render(<AllProjectsSection />);
    await waitFor(() => expect(subscribe).toHaveBeenCalledTimes(2));
  });
});

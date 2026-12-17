import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { AgentEvent, AgentTask } from "@/bindings";
import { useProject } from "@/platform/project";
import { registerActions } from "@/platform/actions";
import { taskActions } from "./taskActions";
import { AgentsStatus } from "./AgentsStatus";
import { useAgents, disconnect, connect } from "./store";

const backend = vi.hoisted(() => ({
  channel: null as { onmessage: (event: AgentEvent) => void } | null,
  tasks: [] as AgentTask[],
  showToolWindow: vi.fn(),
  allTasks: [] as AgentTask[],
  openInput: vi.fn(),
  openProject: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = () => {};
  },
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: {
    agentSubscribe: async (channel: typeof backend.channel) => {
      backend.channel = channel;
      return { status: "ok", data: backend.tasks };
    },
    agentProviders: async () => ({ status: "ok", data: [] }),
    agentChanges: async () => ({ status: "ok", data: [] }),
    agentGroupedChanges: async () => ({ status: "ok", data: { uncommitted: [], commits: [] } }),
    agentEntries: async () => ({ status: "ok", data: [] }),
    agentAllTasks: async () => ({ status: "ok", data: backend.allTasks }),
    agentSubscribeAll: async () => ({ status: "ok", data: [] }),
    agentAutomationSnapshot: async () => ({
      status: "ok",
      data: { host: { activeSchedules: 0, unreadRuns: 0, needsInputRuns: 0 } },
    }),
  },
}));
vi.mock("@/platform/project", async (original) => ({
  ...(await original<typeof import("@/platform/project")>()),
  openProject: backend.openProject,
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({
    openInput: backend.openInput,
    closeInput: vi.fn(),
    activeInput: () => null,
    openTabs: () => [],
  }),
  toolWindowService: () => ({ show: backend.showToolWindow }),
  notifications: () => ({ notify: vi.fn() }),
}));

const task = (id: string, status: AgentTask["status"] = "running"): AgentTask => ({
  id,
  title: id,
  status,
  provider: "codex",
  isolation: "local",
  model: null,
  cwd: "/project",
  branch: null,
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 0,
  updatedMs: 0,
  config: [],
  commands: [],
  usage: null,
  queue: [],
});

const emit = (event: AgentEvent) => act(() => backend.channel!.onmessage(event));
let disposeActions: () => void;
const setSettings = (agents: unknown) =>
  act(() => {
    useProject.setState({ settings: { agents } as never });
  });

beforeEach(async () => {
  vi.clearAllMocks();
  useProject.setState({ settings: null });
  backend.tasks = [];
  backend.allTasks = [];
  localStorage.clear();
  useAgents.setState({ tasks: new Map(), unread: new Set(), sessionLocation: "editor" });
  disposeActions = registerActions(taskActions);
  disconnect();
  await connect();
});

afterEach(() => {
  disposeActions();
});

describe("agents status item settings", () => {
  it("hides entirely when agents.statusBar.show is false", () => {
    emit({ type: "task", task: task("one", "needsInput") });
    setSettings({ statusBar: { show: false } });
    render(<AgentsStatus />);
    expect(screen.queryByRole("button", { name: /needs input/ })).not.toBeInTheDocument();
  });

  it("stays visible with onlyWhenActive when a task needs input, hides when idle", () => {
    setSettings({ statusBar: { onlyWhenActive: true } });
    const { rerender } = render(<AgentsStatus />);
    // Idle: nothing worth attention, hidden.
    expect(screen.queryByRole("button", { name: /running|needs input/ })).not.toBeInTheDocument();
    emit({ type: "task", task: task("one", "needsInput") });
    rerender(<AgentsStatus />);
    expect(screen.getByRole("button", { name: /1 needs input/ })).toBeInTheDocument();
  });

  it("counts tasks from all projects when the scope is all", async () => {
    backend.allTasks = [task("remote", "needsInput")];
    setSettings({ statusBar: { scope: "all" } });
    render(<AgentsStatus />);
    await vi.waitFor(() => expect(screen.getByRole("button", { name: /1 needs input/ })).toBeInTheDocument());
  });

  it("opens the most urgent task on click; without one it shows the tool window", async () => {
    backend.allTasks = [task("remote", "needsInput")];
    setSettings({ statusBar: { scope: "all" } });
    render(<AgentsStatus />);
    await vi.waitFor(() => expect(screen.getByRole("button", { name: /1 needs input/ })).toBeInTheDocument());
    // Landing the switched project's tasks makes the conversation openable in this window.
    backend.openProject.mockImplementation(async () => {
      useAgents.setState((s) => ({ tasks: new Map(s.tasks).set("remote", backend.allTasks[0]!) }));
      return {} as never;
    });
    fireEvent.click(screen.getByRole("button", { name: /1 needs input/ }));
    // A mirrored task belongs to another project: the click switches this window to it and
    // reveals the Agents tool window; the conversation opens once the store knows the task.
    await vi.waitFor(() => expect(backend.openProject).toHaveBeenCalledWith("/project"));
    await vi.waitFor(() => expect(backend.showToolWindow).toHaveBeenCalledWith("agents", true));
    await vi.waitFor(() => expect(backend.openInput).toHaveBeenCalled());
  });
});

import type { AgentEntry, AgentEvent, AgentTask, ProjectInfo } from "@/bindings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { emptyDraft } from "./composerModel";
import { GOAL_COMPLETE_MARKER, createGoal, goalContinuationPrompt, goalStartPrompt } from "./goalMode";
import {
  connect,
  deleteGoal,
  disconnect,
  pauseGoal,
  resumeGoal,
  sendMessage,
  updateComposer,
  useAgents,
} from "./store";

const state = vi.hoisted(() => ({
  channel: null as null | { onmessage: (e: unknown) => void },
  prompt: vi.fn(),
}));

const ok = <T>(data: T) => ({ status: "ok" as const, data });

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = (_e: unknown) => {};
    constructor() {
      state.channel = this;
    }
  },
}));

vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      agentSubscribe: async () => ok([]),
      agentPrompt: state.prompt,
      agentEntries: async () => ok([]),
      agentProviders: async () => ok([]),
      agentRefreshModels: async () => ok(null),
      agentProbe: async () => ok(null),
      agentChanges: async () => ok([]),
      agentGroupedChanges: async () => ok({ uncommitted: [], commits: [] }),
      vcsBranchInfo: async () => ok({ head: "main" }),
      vcsBranches: async () => ok([]),
    },
  };
});

vi.mock("@/platform/hostCommands", async (original) => ({
  ...(await original<typeof import("@/platform/hostCommands")>()),
  hostSupports: () => false,
}));

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ openInput: vi.fn(async () => {}), closeInput: vi.fn(async () => {}) }),
  notifications: () => ({ notify: vi.fn() }),
  toolWindowService: () => ({ show: vi.fn() }),
}));

const task = (status: AgentTask["status"] = "ready"): AgentTask => ({
  id: "t1",
  title: "Goal task",
  provider: "codex",
  status,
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

const userEntry = (text: string): AgentEntry => ({
  type: "user",
  text,
  attachments: [],
  images: [],
  sentMs: 1,
  doneMs: 2,
  steered: false,
});

const emit = (event: AgentEvent) => state.channel?.onmessage(event);

beforeEach(async () => {
  disconnect();
  state.channel = null;
  state.prompt.mockReset().mockResolvedValue(ok(null));
  useProject.setState({
    project: { root: "/project", trusted: true } as ProjectInfo,
    settings: null,
  });
  useAgents.setState({
    goals: new Map(),
    entries: new Map(),
    composers: new Map(),
    pendingPrompts: new Map(),
    tasks: new Map(),
    unread: new Set(),
    history: [],
  });
  await connect();
  useAgents.setState({
    loaded: true,
    tasks: new Map([["t1", task()]]),
    entries: new Map([["t1", []]]),
    composers: new Map(),
    goals: new Map(),
  });
});

afterEach(() => {
  disconnect();
});

describe("goal mode store", () => {
  it("starts a real goal with a wrapped prompt and active goal state", async () => {
    updateComposer("t1", { ...emptyDraft(), text: "Ship the release", goalMode: true });
    await sendMessage("t1", false);
    expect(state.prompt).toHaveBeenCalledWith(
      "t1",
      { text: goalStartPrompt("Ship the release"), files: [], images: [] },
      false,
    );
    expect(useAgents.getState().goals.get("t1")).toMatchObject({
      objective: "Ship the release",
      status: "active",
      rounds: 1,
      maxRounds: 20,
    });
  });

  it("starts a goal from /goal and handles local goal commands", async () => {
    updateComposer("t1", { ...emptyDraft(), text: "/goal Fix the failing tests" });
    await sendMessage("t1", false);
    expect(state.prompt.mock.calls[0]?.[1]).toEqual({
      text: goalStartPrompt("Fix the failing tests"),
      files: [],
      images: [],
    });
    expect(useAgents.getState().goals.get("t1")?.objective).toBe("Fix the failing tests");

    state.prompt.mockClear();
    updateComposer("t1", { ...emptyDraft(), text: "/goal pause" });
    await sendMessage("t1", false);
    expect(state.prompt).not.toHaveBeenCalled();
    expect(useAgents.getState().goals.get("t1")?.status).toBe("paused");

    updateComposer("t1", { ...emptyDraft(), text: "/goal clear" });
    await sendMessage("t1", false);
    expect(useAgents.getState().goals.get("t1")).toBeUndefined();
  });

  it("continues after a turn finishes and stops when the completion marker arrives", async () => {
    const initial = userEntry(goalStartPrompt("Ship the release"));
    useAgents.setState({
      tasks: new Map([["t1", task("running")]]),
      entries: new Map([["t1", [initial]]]),
      goals: new Map([["t1", createGoal("Ship the release")]]),
    });
    emit({ type: "task", task: task("ready") });
    await vi.waitFor(() => expect(state.prompt).toHaveBeenCalledTimes(1));
    expect(state.prompt.mock.calls[0]?.[1]).toEqual({
      text: goalContinuationPrompt({ objective: "Ship the release" }),
      files: [],
      images: [],
    });
    expect(useAgents.getState().goals.get("t1")?.rounds).toBe(2);

    state.prompt.mockClear();
    const completed: AgentEntry = { type: "agent", text: `Done.\n\n${GOAL_COMPLETE_MARKER}` };
    useAgents.setState({
      tasks: new Map([["t1", task("running")]]),
      entries: new Map([["t1", [initial, completed]]]),
    });
    emit({ type: "task", task: task("ready") });
    await vi.waitFor(() => expect(useAgents.getState().goals.get("t1")?.status).toBe("completed"));
    expect(state.prompt).not.toHaveBeenCalled();
  });

  it("pauses at the round limit and supports pause, resume and delete", async () => {
    const initial = userEntry(goalStartPrompt("Ship"));
    useAgents.setState({
      tasks: new Map([["t1", task("running")]]),
      entries: new Map([["t1", [initial]]]),
      goals: new Map([["t1", createGoal("Ship", 1)]]),
    });
    emit({ type: "task", task: task("ready") });
    await vi.waitFor(() => expect(useAgents.getState().goals.get("t1")?.status).toBe("paused"));
    expect(state.prompt).not.toHaveBeenCalled();

    await resumeGoal("t1");
    expect(useAgents.getState().goals.get("t1")).toMatchObject({ status: "active", rounds: 1 });
    expect(state.prompt).toHaveBeenCalledTimes(1);

    pauseGoal("t1");
    expect(useAgents.getState().goals.get("t1")?.status).toBe("paused");
    deleteGoal("t1");
    expect(useAgents.getState().goals.get("t1")).toBeUndefined();
  });
});

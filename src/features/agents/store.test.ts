import { conversationOf } from "@/test/conversation";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent, AgentTask } from "@/bindings";
import { useProject } from "@/platform/project";
import { useActiveWorkspace } from "@/platform/phoneWorkspace";
import { connect, disconnect, openHome, openSubagent, startTask, updateComposer, useAgents } from "./store";
import { SESSION_KIND, subagentKey } from "./model";
import { HOME } from "./storeState";

const backend = vi.hoisted(() => ({
  channel: null as { onmessage: (event: AgentEvent) => void } | null,
  tasks: [] as AgentTask[],
  during: [] as AgentEvent[],
  fail: null as string | null,
  entriesCalls: 0,
  markRead: vi.fn(async (_task: string) => ({ status: "ok" as const, data: null })),
  notify: vi.fn(),
  closeInput: vi.fn(async (_key: string) => {}),
  openInput: vi.fn(async (_input: unknown, _options?: { focus?: boolean }) => {}),
  show: vi.fn(),
  create: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = () => {};
  },
}));

vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      agentSubscribe: async (channel: { onmessage: (event: AgentEvent) => void }) => {
        backend.channel = channel;
        for (const event of backend.during) channel.onmessage(event);
        if (backend.fail) throw new Error(backend.fail);
        return { status: "ok" as const, data: backend.tasks };
      },
      get agentConversation(): ReturnType<typeof conversationOf> {
        return conversationOf(this.agentEntries);
      },
      agentEntries: async () => {
        backend.entriesCalls += 1;
        return { status: "ok" as const, data: [] };
      },
      agentProviders: async () => ({ status: "ok" as const, data: [] }),
      agentChanges: async () => ({ status: "ok" as const, data: [] }),
      agentGroupedChanges: async () => ({ status: "ok" as const, data: { uncommitted: [], commits: [] } }),
      agentSwarmList: async () => ({ status: "ok" as const, data: [] }),
      agentOrganize: async () => ({
        status: "ok" as const,
        data: [true, 0, { groups: [], groupOf: {}, pinned: [], order: {} }],
      }),
      agentCreate: async () => ({ status: "ok" as const, data: await backend.create() }),
      agentReconcileInterrupted: async () => ({
        status: "ok" as const,
        data: { instanceId: "inst", firstReconcile: false, autoResumed: [], interrupted: [] },
      }),
      agentMarkRead: (task: string) => backend.markRead(task),
    },
  };
});

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({
    closeInput: backend.closeInput,
    openTabs: () => [],
    activeInput: () => null,
    openInput: backend.openInput,
  }),
  toolWindowService: () => ({ show: backend.show, isVisible: () => true, onDidChange: () => () => {} }),
  notifications: () => ({ notify: backend.notify, expire: vi.fn() }),
}));

/** Counts `Array.prototype.push` while `run` calls the live subscribe callback. */
function countPushes(run: () => void): number {
  const original = Array.prototype.push;
  let pushes = 0;
  Array.prototype.push = function (this: unknown[], ...items: unknown[]) {
    pushes += 1;
    return original.apply(this, items);
  };
  try {
    run();
  } finally {
    Array.prototype.push = original;
  }
  return pushes;
}

function task(id: string, overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id,
    title: `Task ${id}`,
    status: "running",
    provider: "claude",
    isolation: "local",
    model: null,
    cwd: "/project",
    branch: null,
    base: null,
    baseCommit: null,
    error: null,
    createdMs: 1000,
    updatedMs: 2000,
    config: [],
    commands: [],
    usage: null,
    queue: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  disconnect();
  localStorage.clear();
  useActiveWorkspace.setState({ current: null, previous: null, viewingTask: null, target: null });
  useProject.setState({ project: { root: "/project", name: "project", trusted: true } } as never);
  backend.channel = null;
  backend.tasks = [];
  backend.during = [];
  backend.fail = null;
  backend.entriesCalls = 0;
});

afterEach(() => {
  disconnect();
  vi.restoreAllMocks();
});

it("keeps a task status that arrives before the snapshot resolves", async () => {
  backend.tasks = [task("one", { status: "running" })];
  backend.during = [{ type: "task", task: task("one", { status: "ready" }) }];
  await connect();
  expect(useAgents.getState().tasks.get("one")?.status).toBe("ready");
});

it("drops a task removed before the snapshot resolves", async () => {
  backend.tasks = [task("one", { status: "running", unread: true }), task("two", { status: "ready" })];
  backend.during = [{ type: "removed", id: "one" }];
  await connect();
  expect(useAgents.getState().tasks.has("one")).toBe(false);
  expect(useAgents.getState().tasks.has("two")).toBe(true);
  expect(useAgents.getState().unread.has("one")).toBe(false);
  expect(backend.closeInput).toHaveBeenCalledTimes(1);
  expect(backend.closeInput).toHaveBeenCalledWith("agent:one");
});

it("keeps that status when connect resumes", async () => {
  backend.tasks = [task("one", { status: "running" })];
  backend.during = [{ type: "task", task: task("one", { status: "ready" }) }];
  await connect(new AbortController().signal);
  expect(useAgents.getState().tasks.get("one")?.status).toBe("ready");
});

it("does not reload history on the initial connect", async () => {
  useAgents.setState({ docked: "one" });
  backend.tasks = [task("one")];
  backend.during = [
    { type: "entry", task: "one", subagent: null, index: 0, entry: { type: "agent", text: "while loading" } },
  ];
  await connect();
  expect(backend.entriesCalls).toBe(0);
  expect(useAgents.getState().entries.has("one")).toBe(false);
});

it("reloads history only when resuming an open task", async () => {
  useAgents.setState({ docked: "one" });
  backend.tasks = [task("one")];
  await connect(new AbortController().signal);
  await vi.waitFor(() => expect(backend.entriesCalls).toBe(1));
});

it("keeps attention that arrives before the snapshot and notifies once", async () => {
  backend.tasks = [task("one", { status: "running" })];
  backend.during = [{ type: "attention", task: "one", eventId: "one:finished:1", reason: "finished" }];
  await connect();
  expect(useAgents.getState().unread.has("one")).toBe(true);
  expect(backend.notify.mock.calls.filter(([note]) => note?.key === "agent:one")).toHaveLength(1);
  expect(backend.markRead).not.toHaveBeenCalled();
});

it("does not mark read when replaying an unread task the snapshot already has", async () => {
  backend.tasks = [task("one", { status: "running", unread: true })];
  backend.during = [{ type: "task", task: task("one", { status: "ready", unread: true }) }];
  await connect();
  expect(useAgents.getState().tasks.get("one")?.status).toBe("ready");
  expect(useAgents.getState().unread.has("one")).toBe(true);
  expect(backend.markRead).not.toHaveBeenCalled();
});

it("replays a task event that is older than the snapshot", async () => {
  // updatedMs is not an order across event kinds. Resume already replays the buffered event as-is.
  backend.tasks = [task("one", { status: "ready", updatedMs: 5_000 })];
  backend.during = [{ type: "task", task: task("one", { status: "running", updatedMs: 1_000 }) }];
  await connect();
  expect(useAgents.getState().tasks.get("one")?.status).toBe("running");
  expect(useAgents.getState().tasks.get("one")?.updatedMs).toBe(1_000);
});

it("ignores a late imported task update after removal", async () => {
  const imported = task("one", { imported: true });
  backend.tasks = [imported];
  backend.during = [
    { type: "removed", id: "one" },
    { type: "task", task: imported },
  ];
  await connect();
  expect(useAgents.getState().tasks.has("one")).toBe(false);
});

it("applies a repeated removal without restoring the task", async () => {
  backend.tasks = [task("one", { status: "ready", unread: true })];
  backend.during = [
    { type: "removed", id: "one" },
    { type: "removed", id: "one" },
  ];
  await connect();
  expect(useAgents.getState().tasks.has("one")).toBe(false);
  expect(useAgents.getState().unread.has("one")).toBe(false);
  expect(backend.closeInput).toHaveBeenCalledTimes(2);
  expect(backend.markRead).not.toHaveBeenCalled();
});

it("does not keep events after the initial subscribe fails", async () => {
  backend.fail = "subscribe failed";
  backend.during = [{ type: "task", task: task("during", { status: "ready" }) }];
  await connect();
  expect(useAgents.getState().error).toBe("subscribe failed");
  expect(useAgents.getState().loaded).toBe(true);
  const pushes = countPushes(() => {
    for (let i = 0; i < 5; i++)
      backend.channel!.onmessage({ type: "task", task: task(`later-${i}`, { status: "ready" }) });
  });
  expect({
    tasks: [...useAgents.getState().tasks.keys()],
    pushes,
  }).toEqual({ tasks: [], pushes: 0 });
});

it("does not keep events after a resumed subscribe fails", async () => {
  backend.fail = "subscribe failed";
  backend.during = [{ type: "task", task: task("during", { status: "ready" }) }];
  await expect(connect(new AbortController().signal)).rejects.toThrow("subscribe failed");
  const pushes = countPushes(() => {
    for (let i = 0; i < 5; i++)
      backend.channel!.onmessage({ type: "task", task: task(`later-${i}`, { status: "ready" }) });
  });
  expect({
    tasks: [...useAgents.getState().tasks.keys()],
    pushes,
  }).toEqual({ tasks: [], pushes: 0 });
});

it("drops buffered events when resume is cancelled", async () => {
  const controller = new AbortController();
  backend.tasks = [task("one", { status: "running" })];
  backend.during = [{ type: "task", task: task("one", { status: "ready" }) }];
  const subscribe = connect(controller.signal);
  controller.abort();
  await subscribe;
  expect(useAgents.getState().loaded).toBe(false);
  expect(useAgents.getState().tasks.size).toBe(0);
});

const groups = [
  { id: "g1", name: "One" },
  { id: "g2", name: "Two" },
];

/** Sends the New Task page; the task lands once `finish` runs. */
function send(id: string) {
  let finish = () => {};
  backend.create.mockReturnValueOnce(new Promise((resolve) => (finish = () => resolve(task(id)))));
  updateComposer(HOME, { text: id });
  const sent = startTask("local");
  return async () => {
    finish();
    await sent;
  };
}

it("starts each task in the group its New Task page was opened from", async () => {
  useAgents.setState({ organize: { groups, groupOf: {}, pinned: [] } });
  openHome(undefined, "g1");
  const first = send("first");
  openHome(undefined, "g2");
  const second = send("second");
  await second();
  await first();
  expect(useAgents.getState().organize.groupOf).toEqual({ first: "g1", second: "g2" });
});

it("forgets the group when the next New Task is an ordinary one, or the group is gone", async () => {
  useAgents.setState({ organize: { groups, groupOf: {}, pinned: [] } });
  openHome(undefined, "g1");
  openHome();
  await send("plain")();
  openHome(undefined, "g2");
  useAgents.setState({ organize: { groups: groups.slice(0, 1), groupOf: {}, pinned: [] } });
  await send("orphan")();
  expect(useAgents.getState().organize.groupOf).toEqual({});
});

const subagents = [
  {
    id: "c1",
    parent: null,
    title: "Explore",
    description: null,
    status: "done" as const,
    error: null,
    activity: null,
    startedMs: 1,
    endedMs: 2,
    cancellable: false,
  },
];

it("opens a subagent as its own tab with the task it belongs to", () => {
  useAgents.setState({
    sessionLocation: "editor",
    tasks: new Map([["t1", task("t1", { subagents })]]),
    docked: null,
    dockedSubagent: null,
  });
  openSubagent("t1", "c1");
  expect(backend.openInput).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: SESSION_KIND,
      key: subagentKey("t1", "c1"),
      data: expect.objectContaining({ task: "t1", subagent: "c1", title: "Task t1", subTitle: "Explore" }),
    }),
    { focus: true },
  );
  expect(useAgents.getState().lastTask).toBe("t1");
});

it("opens a subagent in place when conversations are docked", () => {
  useAgents.setState({
    sessionLocation: "toolWindow",
    tasks: new Map([["t1", task("t1", { subagents })]]),
    docked: null,
    dockedSubagent: null,
  });
  openSubagent("t1", "c1");
  expect(useAgents.getState()).toMatchObject({ docked: "t1", dockedSubagent: "c1", homeOpen: false });
  expect(backend.show).toHaveBeenCalled();
  expect(backend.openInput).not.toHaveBeenCalled();
});

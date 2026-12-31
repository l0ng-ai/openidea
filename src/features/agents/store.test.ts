import { act, renderHook } from "@testing-library/react";
import { conversationOf } from "@/test/conversation";
import { deferred } from "@/test/deferred";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent, AgentTask } from "@/bindings";
import { useFormFactor } from "@/platform/formFactor";
import { useProject } from "@/platform/project";
import { useActiveWorkspace } from "@/platform/phoneWorkspace";
import { refreshMcpCatalog, useMcpCatalog, useMcpCatalogSync } from "./mcpModel";
import { EMPTY_MEMORY_CATALOG, refreshMemoryCatalog, useMemoryCatalog, useMemoryCatalogSync } from "./memoryModel";
import { refreshSkillsCatalog, useSkillsCatalog, useSkillsCatalogSync } from "./skillsModel";
import { SESSION_KIND, subagentKey } from "./model";
import {
  closeDockedTab,
  closeInline,
  connect,
  disconnect,
  markVisible,
  openHome,
  openSubagent,
  openTask,
  runQuietly,
  setSessionLocation,
  setTaskMcpOverrides,
  setTaskMemoryOverrides,
  setTaskSkillOverrides,
  startTask,
  updateComposer,
  useAgents,
} from "./store";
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
  setOverride: vi.fn(),
  onIdeEvent: vi.fn((_type: string) => () => {}),
  queues: { mcp: [], src: [], skills: [], mem: [] } as Record<string, Array<() => Promise<never>>>,
  catalog: vi.fn((k: string) => backend.queues[k]?.shift()?.() ?? Promise.resolve([] as never)),
}));

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = () => {};
  },
}));

vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  const ok = async <T>(p: Promise<T>) => ({ status: "ok" as const, data: await p });
  return {
    ...actual,
    isTauri: () => true,
    onIdeEvent: backend.onIdeEvent,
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
      agentSetMcpOverrides: (_: string, o: unknown) => ok(backend.setOverride("mcp", o)),
      agentSetSkillOverrides: (_: string, o: unknown) => ok(backend.setOverride("skill", o)),
      agentSetMemoryOverrides: (_: string, o: unknown) => ok(backend.setOverride("memory", o)),
      agentMcpList: () => ok(backend.catalog("mcp")),
      agentMcpDiscoverSources: () => ok(backend.catalog("src")),
      agentSkillsList: () => ok(backend.catalog("skills")),
      agentMemoryList: () => ok(backend.catalog("mem")),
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
    activePath: () => "/project/app/main.ts",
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
  useAgents.setState({ sessionLocation: "editor", composers: new Map() });
  localStorage.clear();
  useActiveWorkspace.setState({ current: null, previous: null, viewingTask: null, target: null });
  useProject.setState({ project: { root: "/project", name: "project", trusted: true } } as never);
  backend.channel = null;
  backend.tasks = [];
  backend.during = [];
  backend.fail = null;
  backend.entriesCalls = 0;
  for (const q of Object.values(backend.queues)) q.length = 0;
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

it("switches between docked sessions without duplicating tabs or dropping drafts", async () => {
  backend.tasks = [task("one"), task("two"), task("three")];
  await connect();
  useAgents.setState({ sessionLocation: "toolWindow" });
  openTask("one");
  updateComposer("one", { text: "unsent" });
  openTask("two");
  openTask("three");
  openTask("two");
  expect(useAgents.getState()).toMatchObject({ dockedTabs: ["one", "two", "three"], docked: "two" });
  closeDockedTab("two");
  expect(useAgents.getState()).toMatchObject({ dockedTabs: ["one", "three"], docked: "three" });
  closeDockedTab("one");
  expect(useAgents.getState().docked).toBe("three");
  closeDockedTab("three");
  expect(useAgents.getState()).toMatchObject({ dockedTabs: [], docked: null, homeOpen: false });
  expect(useAgents.getState().tasks.get("one")?.status).toBe("running");
  openTask("one");
  expect(useAgents.getState().composers.get("one")?.text).toBe("unsent");
  setSessionLocation("editor");
  expect(useAgents.getState()).toMatchObject({ dockedTabs: [], docked: null, homeOpen: false });
});

it("keeps one New Task tab with its draft, project and group, then replaces it in place", async () => {
  useProject.setState({
    project: {
      ...useProject.getState().project!,
      workspace: { version: 1, name: "Workspace", projects: ["/project/app", "/project/api"] },
    },
  });
  useAgents.setState({ sessionLocation: "toolWindow", organize: { groups, groupOf: {}, pinned: [] } });
  openTask("one");
  openHome();
  openHome("draft", "g1");
  expect(useAgents.getState().draft.projectRoot).toBe("/project/app");
  useAgents.setState((s) => ({ draft: { ...s.draft, projectRoot: "/project/api" } }));
  openTask("two");
  openHome();
  expect(useAgents.getState().draft.projectRoot).toBe("/project/api");
  expect(useAgents.getState()).toMatchObject({ dockedTabs: ["one", HOME, "two"], docked: null, homeOpen: true });
  expect(useAgents.getState().composers.get(HOME)?.text).toBe("draft");
  await send("created")();
  expect(useAgents.getState()).toMatchObject({ dockedTabs: ["one", "created", "two"], docked: "created" });
  expect(useAgents.getState().organize.groupOf).toEqual({ created: "g1" });
});

it("keeps a new draft typed while an earlier task was starting", async () => {
  useAgents.setState({ sessionLocation: "toolWindow" });
  openHome();
  const finish = send("first");
  updateComposer(HOME, { text: "second" });
  await finish();
  expect(useAgents.getState().dockedTabs).toEqual([HOME, "first"]);
  expect(useAgents.getState().composers.get(HOME)?.text).toBe("second");
});

it("removes archived, deleted and missing docked sessions and selects a surviving tab", async () => {
  backend.tasks = [task("one"), task("two"), task("three")];
  await connect();
  useAgents.setState({ sessionLocation: "toolWindow" });
  openHome();
  openTask("one");
  openTask("two");
  openTask("three");
  backend.channel!.onmessage({ type: "task", task: task("two", { status: "archived" }) });
  expect(useAgents.getState()).toMatchObject({ dockedTabs: [HOME, "one", "three"], docked: "three" });
  backend.channel!.onmessage({ type: "removed", id: "three" });
  expect(useAgents.getState()).toMatchObject({ dockedTabs: [HOME, "one"], docked: "one", lastComposer: "one" });
  backend.tasks = [];
  await connect(new AbortController().signal);
  expect(useAgents.getState()).toMatchObject({ dockedTabs: [HOME], docked: null, homeOpen: true });
  disconnect();
  expect(useAgents.getState().dockedTabs).toEqual([]);
});

it("keeps phone navigation to a single inline conversation", () => {
  const initial = useFormFactor.getState();
  try {
    useFormFactor.setState({ formFactor: "phone" });
    openTask("one");
    openTask("two");
    expect(useAgents.getState()).toMatchObject({ dockedTabs: [], docked: "two" });
    closeInline();
    expect(useAgents.getState().docked).toBeNull();
  } finally {
    useFormFactor.setState(initial);
  }
});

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

async function seed(t: AgentTask, n = 1) {
  backend.tasks = [t];
  await connect();
  backend.setOverride.mockReset();
  return Array.from({ length: n }, () => {
    let d!: { resolve: (t: AgentTask) => void; reject: (e?: unknown) => void };
    backend.setOverride.mockReturnValueOnce(new Promise<AgentTask>((resolve, reject) => (d = { resolve, reject })));
    return d;
  });
}
const taskOf = (id = "one") => useAgents.getState().tasks.get(id);
function fail(d: { reject: (e: unknown) => void }, p: Promise<void>, m: string) {
  d.reject(new Error(m));
  return expect(p).rejects.toThrow(m);
}

it("serializes rapid overrides, preserves concurrent updates, and rolls back to confirmed state", async () => {
  const [d1, d2, d3, d4] = await seed(task("one", { status: "running", mcpOverrides: { a: true } }), 4);
  const p1 = setTaskMcpOverrides("one", { a: false });
  backend.channel!.onmessage({ type: "task", task: task("one", { status: "ready", mcpOverrides: { a: true } }) });
  expect(taskOf()).toMatchObject({ status: "ready", mcpOverrides: { a: false } });
  const p2 = setTaskMcpOverrides("one", { b: true });
  await Promise.resolve();
  expect(backend.setOverride).toHaveBeenCalledExactlyOnceWith("mcp", { a: false });
  await fail(d1!, p1, "e1");
  await fail(d2!, p2, "e2");
  expect(taskOf()).toMatchObject({ status: "ready", mcpOverrides: { a: true } });
  const [q1, q2] = [setTaskMcpOverrides("one", { a: false }), setTaskMcpOverrides("one", { c: true })];
  d3!.resolve(task("one", { status: "ready", mcpOverrides: { a: false } }));
  await q1;
  backend.channel!.onmessage({ type: "task", task: task("one", { status: "ready", mcpOverrides: { a: true } }) });
  await fail(d4!, q2, "e4");
  expect(taskOf()?.mcpOverrides).toEqual({ a: false });
});

it("isolates concurrent overrides across MCP, skill, and memory fields", async () => {
  const [mcp, skill, mem] = await seed(task("one", { memoryOverrides: null }), 3);
  const ro = { autoMemory: "readOnly" } as const;
  const pMcp = setTaskMcpOverrides("one", { g: false });
  const [pSkill, pMem] = [setTaskSkillOverrides("one", { s: "off" }), setTaskMemoryOverrides("one", ro)];
  await Promise.resolve();
  expect(backend.setOverride.mock.calls.map(([k]) => k)).toEqual(["mcp", "skill", "memory"]);
  const stale = task("one", { mcpOverrides: { g: false }, skillOverrides: {}, memoryOverrides: null });
  backend.channel!.onmessage({ type: "task", task: stale });
  mcp!.resolve(stale);
  await pMcp;
  expect(taskOf()).toMatchObject({ mcpOverrides: { g: false }, skillOverrides: { s: "off" }, memoryOverrides: ro });
  skill!.resolve(task("one", { mcpOverrides: { g: false }, skillOverrides: { s: "off" }, memoryOverrides: null }));
  await Promise.all([pSkill, fail(mem!, pMem, "mem fail")]);
  expect(taskOf()).toMatchObject({ mcpOverrides: { g: false }, skillOverrides: { s: "off" }, memoryOverrides: null });
});

it("handles removal, disconnect, and reconnect snapshots around pending overrides", async () => {
  const [d1, d2] = await seed(task("one", { mcpOverrides: { a: true } }), 2);
  backend.tasks = [task("one", { mcpOverrides: { srv: true } })];
  const [resuming, p0] = [connect(new AbortController().signal), setTaskMcpOverrides("one", { opt: true })];
  await resuming;
  expect(taskOf()?.mcpOverrides).toEqual({ opt: true });
  await fail(d1!, p0, "snap");
  expect(taskOf()?.mcpOverrides).toEqual({ srv: true });
  const [p1, p2] = [setTaskMcpOverrides("one", { a: false }), setTaskMcpOverrides("one", { b: false })];
  await Promise.resolve();
  backend.channel!.onmessage({ type: "removed", id: "one" });
  d2!.resolve(task("one", { mcpOverrides: { a: false } }));
  await Promise.all([p1, p2]);
  expect([backend.setOverride.mock.calls.length, taskOf("one")]).toEqual([2, undefined]);
  const [d3] = await seed(task("two"));
  const [q1, q2] = [setTaskMcpOverrides("two", { a: false }), setTaskMcpOverrides("two", { b: false })];
  await Promise.resolve();
  disconnect();
  await Promise.all([fail(d3!, q1, "gone"), q2]);
  expect([backend.setOverride.mock.calls.length, taskOf("two")]).toEqual([1, undefined]);
});

async function withViewed(tasks: AgentTask[], ids: readonly string[], run: () => void) {
  backend.tasks = tasks;
  await connect();
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const hides = ids.map(markVisible);
  try {
    run();
  } finally {
    for (const hide of hides) hide();
    focus.mockRestore();
  }
}

it("marks a viewed task read on the host when attention arrives", () =>
  withViewed([task("one", { status: "running" })], ["one"], () => {
    backend.channel!.onmessage({ type: "task", task: task("one", { status: "ready", unread: true }) });
    backend.channel!.onmessage({ type: "attention", task: "one", eventId: "one:finished:1", reason: "finished" });
    expect(useAgents.getState().unread.has("one")).toBe(false);
    expect(backend.markRead).toHaveBeenCalledExactlyOnceWith("one");
  }));

it("does not clear host unread on a task snapshot without attention", () =>
  withViewed([task("one", { status: "ready" })], ["one"], () => {
    backend.channel!.onmessage({ type: "task", task: task("one", { status: "ready", unread: true }) });
    expect(backend.markRead).not.toHaveBeenCalled();
  }));

it("skips host mark-read for quiet, archived, or unknown tasks on attention", () => {
  const ids = ["quiet", "archived", "missing"];
  return withViewed([task("quiet", { status: "running" }), task("archived", { status: "archived" })], ids, () => {
    const stopQuiet = runQuietly("quiet");
    try {
      for (const id of ids)
        backend.channel!.onmessage({ type: "attention", task: id, eventId: `${id}:finished:1`, reason: "finished" });
      expect(backend.markRead).not.toHaveBeenCalled();
    } finally {
      stopQuiet();
    }
  });
});

const KEYS = ["mcp", "src", "skills", "mem"] as const;
const refreshAll = () => Promise.all([refreshMcpCatalog(), refreshSkillsCatalog(), refreshMemoryCatalog()]);
const catalogSnap = () => [useMcpCatalog.getState(), useSkillsCatalog.getState(), useMemoryCatalog.getState()];
const payload = (tag: string, workspaceTrusted = true) => ({
  mcp: [{ id: tag, name: tag }] as never,
  src: [{ id: tag }] as never,
  skills: [{ skill: { name: tag } }] as never,
  mem: { entries: [{ id: tag }], providers: [], workspaceTrusted } as never,
});
const snap = (tag?: string, trusted = true) => {
  const p = tag ? payload(tag, trusted) : { mcp: [], src: [], skills: [], mem: EMPTY_MEMORY_CATALOG };
  return [
    { servers: p.mcp, sources: p.src, loaded: !!tag, probes: {}, probing: {} },
    { skills: p.skills, loaded: !!tag },
    { catalog: p.mem, loaded: !!tag },
  ];
};
function queueCatalog(tag: string, trusted = true) {
  const p = payload(tag, trusted);
  const d = { mcp: deferred(), src: deferred(), skills: deferred(), mem: deferred() };
  for (const k of KEYS) backend.queues[k]!.push(() => d[k].promise as Promise<never>);
  return (wait?: Promise<unknown>) => (KEYS.forEach((k) => d[k].resolve(p[k])), wait);
}

it("leaves MCP catalog unloaded when both list and discoverSources fail", async () => {
  const fail = () => Promise.reject(new Error("fail"));
  backend.queues.mcp!.push(fail, () => Promise.resolve(payload("ok").mcp));
  backend.queues.src!.push(fail, fail);
  await refreshMcpCatalog();
  expect(useMcpCatalog.getState()).toMatchObject({ servers: [], sources: [], loaded: false });
  await refreshMcpCatalog();
  expect(useMcpCatalog.getState()).toMatchObject({ servers: payload("ok").mcp, sources: [], loaded: true });
});

it("refetches catalogs on same-root trust toggle without duplicating settingsChanged listeners", async () => {
  queueCatalog("trusted", true)();
  renderHook(() => (useMcpCatalogSync(true), useSkillsCatalogSync(true), useMemoryCatalogSync(true)));
  await vi.waitFor(() => expect(catalogSnap()).toEqual(snap("trusted", true)));
  expect(backend.onIdeEvent.mock.calls.filter(([t]) => t === "settingsChanged")).toHaveLength(3);
  const finishNext = queueCatalog("untrusted", false);
  disconnect();
  act(() => useProject.setState({ project: { root: "/project", name: "project", trusted: false } } as never));
  expect(KEYS.map((k) => backend.catalog.mock.calls.filter(([c]) => c === k).length)).toEqual([2, 2, 2, 2]);
  finishNext();
  await vi.waitFor(() => expect(catalogSnap()).toEqual(snap("untrusted", false)));
  expect(backend.onIdeEvent.mock.calls.filter(([t]) => t === "settingsChanged")).toHaveLength(3);
});

it("resets catalogs on disconnect and drops stale or out-of-order refreshes", async () => {
  const [finishStale, a] = [queueCatalog("old"), payload("a")];
  useMcpCatalog.setState({ servers: a.mcp, sources: a.src, loaded: true, probes: { a: a.mcp }, probing: { a: true } });
  useSkillsCatalog.setState({ skills: a.skills, loaded: true });
  useMemoryCatalog.setState({ catalog: a.mem, loaded: true });
  const inflight = refreshAll();
  disconnect();
  expect(catalogSnap()).toEqual(snap());
  await finishStale(inflight);
  expect(catalogSnap()).toEqual(snap());
  const [finishFirst, finishSecond] = [queueCatalog("first"), queueCatalog("second")];
  const [first, second] = [refreshAll(), refreshAll()];
  useMcpCatalog.setState({ servers: payload("local").mcp, loaded: true });
  await finishSecond(second);
  await finishFirst(first);
  expect(catalogSnap()).toEqual(snap("second"));
});

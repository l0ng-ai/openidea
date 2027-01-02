import { conversationOf } from "@/test/conversation";
import { gzipSync } from "node:zlib";
import * as phoneRoute from "@/phone/route";
import { useActiveWorkspace, type Workspace } from "@/platform/phoneWorkspace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEntry, AgentTask, ProjectInfo } from "@/bindings";
import { useRemote } from "@/platform/remote";
import { DRAFT_KEY, savedDraft } from "./storePersistence";
import { useProject } from "@/platform/project";
import { reviewRequest, type ReviewTarget } from "./phoneReply";
import type { Decision } from "./phoneTasks";
import { loadOrganize, saveOrganize } from "./organize";
import { pinTasks } from "./storeOrganize";
import { HOME_KEY, SESSION_KIND, TOOL_WINDOW, sessionKey } from "./model";
import {
  HOME,
  composerDraft,
  connect,
  disconnect,
  forkTask,
  loadSavedComposerDrafts,
  retrySubmittedDraft,
  sendMessage,
  startTask,
  setTasksUnread,
  submittedDraft,
  updateComposer,
  updateDraft,
  useAgents,
} from "./store";

const backend = vi.hoisted(() => ({
  create: vi.fn(),
  fork: vi.fn(),
  prompt: vi.fn(),
  subscribe: vi.fn(),
  providers: vi.fn(),
  mobileSubscribe: vi.fn(),
  entries: vi.fn(),
  page: null as null | ((task: string, subagent: string | null, before: number | null, from: number | null) => unknown),
  respond: vi.fn(),
  organize: vi.fn(),
  markUnread: vi.fn(),
  open: vi.fn(),
  close: vi.fn(),
  show: vi.fn(),
  closeAvailable: true,
  tasks: [] as AgentTask[],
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
    agentCreate: backend.create,
    agentOrganize: backend.organize,
    agentMarkUnread: backend.markUnread,
    agentFork: backend.fork,
    agentPrompt: backend.prompt,
    agentSubscribe: backend.subscribe,
    agentSubscribeMobile: backend.mobileSubscribe,
    get agentConversation() {
      return conversationOf(this.agentEntries);
    },
    get agentEntriesMobile() {
      return backend.page ?? (async () => missing("agent_entries_mobile"));
    },
    agentEntries: backend.entries,
    agentRespond: backend.respond,
    agentProviders: backend.providers,
  },
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({
    openInput: backend.open,
    closeInput: backend.closeAvailable ? backend.close : undefined,
    openTabs: () => [],
  }),
  toolWindowService: () => ({ show: backend.show }),
}));

const missing = (command: string) => ({
  status: "error" as const,
  error: { kind: "protocol", message: `command ${command} is not available remotely`, data: null },
});
const ok = <T>(data: T) => ({ status: "ok" as const, data });
function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const task = (id: string, cwd = "/project-a"): AgentTask => ({
  id,
  cwd,
  title: id,
  provider: "codex",
  status: "ready",
  isolation: "local",
  model: null,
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
const setProject = (root: string | null) =>
  useProject.setState({
    project: root === null ? null : ({ root, trusted: true } as ProjectInfo),
  });

beforeEach(() => {
  disconnect();
  localStorage.clear();
  vi.resetAllMocks();
  backend.page = null;
  backend.closeAvailable = true;
  backend.close.mockResolvedValue(true);
  backend.organize.mockResolvedValue(ok([false, 0, { groups: [], groupOf: {}, pinned: [], order: {} }]));
  backend.providers.mockResolvedValue(ok([]));
  backend.tasks = [task("source")];
  backend.subscribe.mockImplementation(async () => ok(backend.tasks));
  setProject("/project-a");
  useProject.setState({ settings: null });
  useAgents.setState({
    loaded: true,
    tasks: new Map([["source", task("source")]]),
    entries: new Map(),
    providers: [],
    draft: { provider: "codex", config: {}, isolation: "local", base: "main" },
    history: [],
    composers: new Map(),
    lastComposer: HOME,
    focus: null,
    sessionLocation: "editor",
    docked: null,
    lastTask: null,
    homeOpen: true,
  });
  updateComposer(HOME, { text: "submitted in A" });
});
afterEach(() => disconnect());

it("separates phone drafts and restores the reader when two hosts share the same folder and task ids", async () => {
  const visit = async (key: string) => {
    disconnect();
    useActiveWorkspace.setState({ current: { key, path: "/project-a" } as Workspace });
    await connect();
  };
  try {
    await visit("studio");
    const file = { path: "/project-a/cart.ts", rel: "cart.ts", attached: true };
    const image = { mimeType: "image/png", data: "AAA", name: "cart.png" };
    const config = { model: "opus", mode: "plan" };
    updateDraft({ provider: "claude", config, isolation: "worktree", isolationChosen: true, worktreePath: "/cart" });
    updateComposer(HOME, { text: "Studio task" });
    updateComposer("source", { text: "Studio draft", files: [file], images: [image] });
    useAgents.setState({ docked: "source", scrollPositions: new Map([["source", { top: 83, stick: false }]]) });
    await visit("orbit");
    expect(useAgents.getState().draft).toEqual(savedDraft({ provider: "claude", config: { model: "opus" } }));
    expect(composerDraft(HOME).text).toBe("");
    expect(composerDraft("source").files).toEqual([]);
    expect(composerDraft("source").images).toEqual([]);
    expect(useAgents.getState().docked).toBeNull();
    updateDraft({ provider: "codex", config: { model: "gpt" } });
    updateComposer("source", { text: "Orbit draft" });
    await visit("studio");
    expect(useAgents.getState().draft).toMatchObject({ provider: "claude", config, worktreePath: "/cart" });
    expect(composerDraft(HOME).text).toBe("Studio task");
    expect(composerDraft("source")).toMatchObject({ text: "Studio draft", files: [file], images: [image] });
    expect(loadSavedComposerDrafts().get("source")).toMatchObject({ text: "Studio draft", files: [file], images: [] });
    expect(useAgents.getState().docked).toBe("source");
    expect(useAgents.getState().scrollPositions.get("source")?.top).toBe(83);
    await visit("orbit");
    expect(loadSavedComposerDrafts().get("source")?.text).toBe("Orbit draft");
    expect(composerDraft("source").text).toBe("Orbit draft");
    expect(backend.prompt).not.toHaveBeenCalled();
  } finally {
    disconnect();
    useActiveWorkspace.setState({ current: null });
  }
});

describe("phone approval revalidation", () => {
  const active = () => true;
  const target: ReviewTarget = {
    workspace: "studio",
    task: "source",
    request: { type: "permission", id: 7 },
    index: 0,
  };
  const entry: Decision = {
    type: "permission",
    id: 7,
    title: "Run tests",
    command: "pnpm test",
    options: [{ id: "once", name: "Allow once", kind: "allow_once" }],
    chosen: null,
  };
  const submission = { entry, value: "once" };
  beforeEach(() => {
    useActiveWorkspace.setState({ current: { key: "studio" } as Workspace, viewingTask: "source" });
    useAgents.setState({ docked: "source", tasks: new Map([["source", { ...task("source"), status: "needsInput" }]]) });
  });
  afterEach(() => useActiveWorkspace.setState({ current: null, viewingTask: null }));

  it("refuses a reused request id for a different command", async () => {
    backend.entries.mockResolvedValue(ok([{ ...entry, command: "pnpm run build" }]));
    expect((await reviewRequest(target, active, submission)).state).toBe("changed");
    expect(backend.respond).not.toHaveBeenCalled();
  });

  it.each(["switch", "answered"])("doesn't answer an old snapshot overtaken by a %s event", async (kind) => {
    const pending = deferred();
    backend.entries.mockReturnValue(pending.promise);
    const response = reviewRequest(target, active, submission);
    if (kind === "switch") useActiveWorkspace.setState({ current: { key: "orbit" } as Workspace });
    else useAgents.setState({ entries: new Map([["source", [{ ...entry, chosen: "Decline" }]]]) });
    pending.resolve(ok([entry]));
    await response;
    expect(backend.respond).not.toHaveBeenCalled();
  });

  it("requires host confirmation rather than treating a command acknowledgement as the decision", async () => {
    backend.entries.mockResolvedValue(ok([entry]));
    backend.respond.mockResolvedValue(ok(null));
    expect((await reviewRequest(target, active, submission)).state).toBe("waiting");
    expect((await reviewRequest(target, active, submission)).state).toBe("waiting");
    backend.entries.mockResolvedValue(ok([{ ...entry, chosen: "Allow once" }]));
    expect((await reviewRequest(target, active)).state).toBe("confirmed");
    expect(backend.respond).toHaveBeenCalledExactlyOnceWith("source", 7, "once");
  });

  it("does not block a later turn reusing a permission number after a lost acknowledgement", async () => {
    backend.entries.mockResolvedValue(ok([entry]));
    backend.respond.mockResolvedValue(ok(null));
    expect((await reviewRequest(target, active, submission)).state).toBe("waiting");
    backend.entries.mockResolvedValue(ok([{ ...entry, chosen: "Cancelled" }, entry]));
    expect(await reviewRequest({ ...target, index: 1 }, active)).toMatchObject({ state: "ready", index: 1 });
    expect((await reviewRequest(target, active)).state).toBe("confirmed");
    expect(backend.respond).toHaveBeenCalledOnce();
  });

  const question: Decision = {
    type: "question",
    id: "ask-42",
    title: "Which branch?",
    chosen: null,
    questions: [{ question: "Which branch?", options: [{ label: "main" }] }],
  };
  const mobilePage = (start: number, entries: AgentEntry[]) =>
    ok({ start, earlier: [], entries: gzipSync(JSON.stringify(entries)).toString("base64"), images: [] });

  it("reads only the reviewed entry from a large session and shows a pending question", async () => {
    const at = 4360;
    backend.page = vi.fn(async (_task, _subagent, before, from) => {
      expect([before, from]).toEqual([at + 1, at]);
      return mobilePage(at, [question]);
    });
    backend.entries.mockRejectedValue(new Error("must not read the full conversation"));
    const result = await reviewRequest(
      { workspace: "studio", task: "source", request: { type: "question", id: "ask-42" }, index: at },
      active,
    );
    expect(result).toEqual({ state: "ready", entry: question, index: at });
    expect(backend.page).toHaveBeenCalledExactlyOnceWith("source", null, at + 1, at);
    expect(backend.entries).not.toHaveBeenCalled();
  });

  it("finds a pending question from the bounded recent page without loading full entries", async () => {
    const at = 4360;
    backend.page = vi.fn(async (_task, _subagent, before, from) => {
      expect([before, from]).toEqual([null, null]);
      return mobilePage(at, [question]);
    });
    backend.entries.mockRejectedValue(new Error("must not read the full conversation"));
    const result = await reviewRequest(
      { workspace: "studio", task: "source", request: { type: "question", id: "ask-42" } },
      active,
    );
    expect(result).toEqual({ state: "ready", entry: question, index: at });
    expect(backend.page).toHaveBeenCalledExactlyOnceWith("source", null, null, null);
    expect(backend.entries).not.toHaveBeenCalled();
  });

  it("reads earlier pages when the pending question is not in the recent one", async () => {
    backend.page = vi.fn(async (_task, _subagent, before) =>
      before === null ? mobilePage(200, [entry]) : mobilePage(100, [question]),
    );
    const result = await reviewRequest(
      { workspace: "studio", task: "source", request: { type: "question", id: "ask-42" } },
      active,
    );
    expect(result).toEqual({ state: "ready", entry: question, index: 100 });
    expect(backend.page).toHaveBeenLastCalledWith("source", null, 200, null);
  });

  it("uses the loaded conversation index to read one entry instead of the recent page", async () => {
    const at = 5;
    useAgents.setState({
      entries: new Map([["source", [entry, entry, entry, entry, entry, question]]]),
    });
    backend.page = vi.fn(async (_task, _subagent, before, from) => {
      expect([before, from]).toEqual([at + 1, at]);
      return mobilePage(at, [question]);
    });
    const result = await reviewRequest(
      { workspace: "studio", task: "source", request: { type: "question", id: "ask-42" } },
      active,
    );
    expect(result).toEqual({ state: "ready", entry: question, index: at });
    expect(backend.page).toHaveBeenCalledExactlyOnceWith("source", null, at + 1, at);
    expect(backend.entries).not.toHaveBeenCalled();
  });
});

it("restores every task field from the phone subscription without a second subscription", async () => {
  const served = vi.spyOn(phoneRoute, "phoneServes").mockImplementation((name) => name === "agent_subscribe_mobile");
  try {
    const tasks = [task("一个会话"), task("second")];
    const shared = { name: "shared", description: "相同", hint: null };
    const other = { name: "shared", description: "different", hint: null };
    const reviewer = { name: "code-reviewer", description: "Reviews a change" };
    const runner = { name: "test-runner", description: "Runs the tests" };
    const packed = [
      tasks,
      [shared, other],
      [
        [0, 1],
        [1, 0],
      ],
      [reviewer, runner],
      [[1, 0], []],
    ];
    backend.mobileSubscribe.mockResolvedValue(ok(gzipSync(JSON.stringify(packed)).toString("base64")));
    tasks[0]!.commands = [shared, other];
    tasks[1]!.commands = [other, shared];
    tasks[0]!.subagentTypes = [runner, reviewer];
    await connect();
    expect([...useAgents.getState().tasks.values()]).toEqual(tasks);
    expect(backend.subscribe).not.toHaveBeenCalled();
  } finally {
    served.mockRestore();
  }
});

it("keeps the agent chosen in each project", async () => {
  await connect();
  updateDraft({ provider: "claude", config: { model: "opus" } });

  disconnect();
  setProject("/project-b");
  await connect();
  // Nothing chosen here yet: the last choice carries over.
  expect(useAgents.getState().draft.provider).toBe("claude");
  updateDraft({ provider: "codex", config: { model: "gpt" } });

  disconnect();
  setProject("/project-a");
  const connecting = connect();
  expect(useAgents.getState().draft).toMatchObject({ provider: "claude", config: { model: "opus" } });
  await connecting;

  disconnect();
  setProject("/project-b");
  await connect();
  expect(useAgents.getState().draft).toMatchObject({ provider: "codex", config: { model: "gpt" } });
});

it("migrates the global agent and model without copying permissions or tool access", async () => {
  localStorage.setItem(
    DRAFT_KEY,
    JSON.stringify({
      provider: "codex",
      config: { model: "gpt", mode: "danger-full-access", "openidea.approval": "bypass", allow_all: "true" },
      mcpOverrides: { private: true },
      skillOverrides: { private: "on" },
      base: "private",
      worktreePath: "/old",
    }),
  );
  await connect();
  expect(useAgents.getState().draft).toEqual(savedDraft({ provider: "codex", config: { model: "gpt" } }));
});

it("loads the last choice on first use without copying another project's mode or approvals", async () => {
  await connect();
  const config = { model: "opus", mode: "bypassPermissions", customPermission: "on" };
  updateDraft({ provider: "claude", config, base: "private", mcpOverrides: { private: true } });
  disconnect();
  setProject("/project-b");
  await connect();
  expect(useAgents.getState().draft).toEqual(savedDraft({ provider: "claude", config: { model: "opus" } }));
  updateDraft({ provider: "codex", config: { model: "gpt", approval: "bypass" } });
  disconnect();
  setProject("/project-a");
  await connect();
  expect(useAgents.getState().draft).toMatchObject({ config, base: "private", mcpOverrides: { private: true } });
  disconnect();
  setProject("/project-c");
  await connect();
  expect(useAgents.getState().draft).toEqual(savedDraft({ provider: "codex", config: { model: "gpt" } }));
});

it("isolates approval choices between members of a workspace", async () => {
  useProject.setState({
    project: { root: "/ws", trusted: true, workspace: { projects: ["/a", "/b"] } } as ProjectInfo,
  });
  await connect();
  updateDraft({ provider: "claude", config: { model: "opus", mode: "bypassPermissions" } });
  updateDraft({ projectRoot: "/b" });
  expect(useAgents.getState().draft.config).toEqual({ model: "opus" });
  updateDraft({ provider: "codex", config: { model: "gpt" } });
  disconnect();
  await connect();
  expect(useAgents.getState().draft).toMatchObject({ projectRoot: "/b", provider: "codex", config: { model: "gpt" } });
  updateDraft({ projectRoot: "/a" });
  expect(useAgents.getState().draft.config).toEqual({ model: "opus", mode: "bypassPermissions" });
});

it("restores the remaining member's settings when a parked phone workspace loses its selected member", async () => {
  const open = async (projects: string[]) => {
    useProject.setState({ project: { root: "/ws", trusted: true, workspace: { projects } } as ProjectInfo });
    await connect();
  };
  useActiveWorkspace.setState({ current: { key: "phone-ws", path: "/ws" } as Workspace });
  try {
    await open(["/a", "/b"]);
    updateDraft({ provider: "codex", config: { model: "gpt" } });
    updateDraft({ projectRoot: "/b", provider: "claude", config: { model: "opus", mode: "plan" } });
    disconnect();
    await open(["/a"]);
    expect(useAgents.getState().draft).toMatchObject({
      projectRoot: "/a",
      provider: "codex",
      config: { model: "gpt" },
    });
  } finally {
    disconnect();
    useActiveWorkspace.setState({ current: null });
  }
});

it("separates local and remote projects at the same path", async () => {
  await connect();
  updateDraft({ provider: "claude", config: { model: "opus", mode: "bypassPermissions" } });
  disconnect();
  useRemote.setState({
    session: { root: "/project-a", target: { kind: "ssh", config: "work" }, host: "work", os: "linux", commands: [] },
  });
  try {
    await connect();
    expect(useAgents.getState().draft.config).toEqual({ model: "opus" });
    updateDraft({ provider: "codex", config: { model: "gpt" } });
  } finally {
    disconnect();
    useRemote.setState({ session: null });
  }
  await connect();
  expect(useAgents.getState().draft.config).toEqual({ model: "opus", mode: "bypassPermissions" });
});

const layout = {
  groups: [{ id: "g", name: "Review" }],
  groupOf: { other: "g" },
  pinned: ["a", "b", "c"],
  order: { pinned: ["c", "b", "a"] },
};
const records = ["source", "a", "b", "c", "other"].map((id) => task(id));

it("seeds the shared list from the desktop and listens for edits from the phone", async () => {
  backend.tasks = records;
  saveOrganize("/project-a", layout);
  backend.organize.mockResolvedValue(ok([true, 1, layout]));
  await connect();
  expect(backend.organize).toHaveBeenCalledWith("/project-a", 0, layout);
  const channel = backend.subscribe.mock.calls[0]![0];
  channel.onmessage({ type: "taskOrganization", revision: 2, organization: { ...layout, pinned: ["source"] } });
  channel.onmessage({ type: "taskOrganization", revision: 1, organization: layout });
  expect(useAgents.getState().organize.pinned).toEqual(["source"]);
  expect(loadOrganize("/project-a").pinned).toEqual(["source"]);
  disconnect();
  channel.onmessage({ type: "taskOrganization", revision: 3, organization: layout });
  expect(useAgents.getState().organize.pinned).toEqual([]);
});

it("ignores the phone's old pin, then reapplies a phone edit over a concurrent desktop change", async () => {
  const served = vi.spyOn(phoneRoute, "phoneServes").mockImplementation((name) => name !== "agent_subscribe_mobile");
  try {
    backend.tasks = records;
    saveOrganize("/project-a", { ...layout, pinned: ["source"] });
    backend.organize.mockResolvedValueOnce(ok([false, 1, layout]));
    await connect();
    expect(backend.organize).toHaveBeenCalledWith("/project-a", 0, null);
    expect(useAgents.getState().organize).toEqual(layout);
    const desktop = { ...layout, pinned: ["a", "b"] };
    const merged = { ...layout, pinned: ["a", "b", "source"] };
    backend.organize.mockResolvedValueOnce(ok([false, 2, desktop])).mockResolvedValueOnce(ok([true, 3, merged]));
    pinTasks(["source"], true);
    await vi.waitFor(() => expect(backend.organize).toHaveBeenLastCalledWith("/project-a", 2, merged));
    expect(useAgents.getState().organize).toEqual(merged);
  } finally {
    served.mockRestore();
  }
});

it("keeps a second edit made before the host acknowledges the first one", async () => {
  backend.tasks = records;
  backend.organize.mockResolvedValueOnce(ok([false, 1, layout]));
  await connect();
  const channel = backend.subscribe.mock.calls[0]![0];
  const reply = deferred();
  const first = { ...layout, pinned: [...layout.pinned, "source"] };
  const second = { ...first, pinned: [...first.pinned, "other"] };
  backend.organize.mockReturnValueOnce(reply.promise).mockResolvedValueOnce(ok([true, 3, second]));
  pinTasks(["source"], true);
  channel.onmessage({ type: "taskOrganization", revision: 2, organization: first });
  pinTasks(["other"], true);
  reply.resolve(ok([true, 2, first]));
  await vi.waitFor(() => expect(backend.organize).toHaveBeenLastCalledWith("/project-a", 2, second));
  expect(useAgents.getState().organize).toEqual(second);
});

it("sends an edit queued behind an unacknowledged one after switching projects and back", async () => {
  backend.tasks = records;
  backend.organize.mockResolvedValueOnce(ok([false, 1, layout]));
  await connect();
  const reply = deferred();
  const first = { ...layout, pinned: [...layout.pinned, "source"] };
  const second = { ...first, pinned: [...first.pinned, "other"] };
  backend.organize.mockReturnValueOnce(reply.promise);
  pinTasks(["source"], true);
  pinTasks(["other"], true);
  // The window leaves the project before the host answers the first pin.
  disconnect();
  setProject("/project-b");
  await connect();
  reply.resolve(ok([true, 2, first]));
  backend.organize.mockClear();
  // Back in the project: its cached list is stale, so the host answers with its own (with the
  // first pin), and the second pin is sent over it.
  backend.organize.mockResolvedValueOnce(ok([false, 2, first])).mockResolvedValueOnce(ok([true, 3, second]));
  setProject("/project-a");
  await connect();
  await vi.waitFor(() => expect(backend.organize).toHaveBeenLastCalledWith("/project-a", 2, second));
  expect(useAgents.getState().organize.pinned).toEqual(second.pinned);
});

it("ignores a delayed task list from the project the phone left", async () => {
  const reply = deferred();
  backend.tasks = records;
  backend.organize.mockReturnValueOnce(reply.promise);
  const connecting = connect();
  await vi.waitFor(() => expect(backend.organize).toHaveBeenCalledOnce());
  disconnect();
  setProject("/project-b");
  await connect();
  reply.resolve(ok([false, 7, layout]));
  await connecting;
  expect(useAgents.getState().organize.pinned).toEqual([]);
});

type Organization = { groups: { id: string; name: string }[]; groupOf: Record<string, string>; pinned: string[] };
/** The project host's task list, as `agent_organize` keeps it: a write lands only at the current revision. */
function sharedHost() {
  const lists = new Map<string, [number, Organization]>();
  backend.organize.mockImplementation((root: string, revision: number, next: Organization | null) => {
    const [current, saved] = lists.get(root) ?? [0, { groups: [], groupOf: {}, pinned: [] }];
    if (!next || current !== revision) return Promise.resolve(ok([false, current, saved]));
    lists.set(root, [current + 1, next]);
    return Promise.resolve(ok([true, current + 1, next]));
  });
  return { list: (root: string) => lists.get(root) };
}

it("keeps another desktop's groups when this one first synced an empty list", async () => {
  const host = sharedHost();
  backend.tasks = records;
  // Desktop B has no groups: it opens the project twice, from the list it cached the first time.
  await connect();
  disconnect();
  await connect();
  disconnect();
  // Desktop A, with the groups it kept before the host shared them, opens the project.
  localStorage.clear();
  saveOrganize("/project-a", layout);
  await connect();
  expect(useAgents.getState().organize).toEqual(layout);
  expect(host.list("/project-a")?.[1]).toEqual(layout);
});

it("still shares an empty list when the last pin is removed", async () => {
  const host = sharedHost();
  backend.tasks = records;
  saveOrganize("/project-a", { groups: [], groupOf: {}, pinned: ["a"] });
  await connect();
  expect(host.list("/project-a")).toEqual([1, { groups: [], groupOf: {}, pinned: ["a"], order: {} }]);
  pinTasks(["a"], false);
  await vi.waitFor(() =>
    expect(host.list("/project-a")).toEqual([2, { groups: [], groupOf: {}, pinned: [], order: {} }]),
  );
});

it("shares manual unread marks and clears completed tasks read on another device", async () => {
  backend.markUnread.mockResolvedValue(ok(null));
  await connect();
  setTasksUnread(["source"], true);
  expect(backend.markUnread).toHaveBeenCalledWith("source");
  const channel = backend.subscribe.mock.calls[0]![0];
  channel.onmessage({ type: "task", task: { ...task("source"), unread: true } });
  channel.onmessage({ type: "task", task: { ...task("source"), unread: false } });
  expect(useAgents.getState().unread.has("source")).toBe(false);
});

it("shows the project tasks while provider discovery is pending", async () => {
  useAgents.setState({ loaded: false, tasks: new Map() });
  const lookup = deferred();
  backend.providers.mockReturnValueOnce(lookup.promise);
  const connected = connect();
  await vi.waitFor(() => expect(backend.providers).toHaveBeenCalledOnce());
  expect(useAgents.getState().loaded).toBe(true);
  expect(useAgents.getState().tasks.has("source")).toBe(true);
  lookup.resolve(ok([{ id: "codex" }]));
  await connected;
  expect(useAgents.getState().providers[0]?.id).toBe("codex");
});

it("retains the submitted file paths for retry without consuming a newer draft", async () => {
  backend.prompt.mockResolvedValue(ok(null));
  updateComposer("source", { text: "inspect", files: [{ path: "/project-a/a.txt", rel: "a.txt", attached: true }] });
  await sendMessage("source", false);
  const sent = backend.prompt.mock.calls[0]![1];
  const original = submittedDraft("source", sent.text)!;
  expect(original.files[0]?.path).toBe("/project-a/a.txt");
  updateComposer("source", { text: "new draft" });
  await retrySubmittedDraft("source", original);
  expect(backend.prompt.mock.calls[1]![1]).toEqual(sent);
  expect(composerDraft("source").text).toBe("new draft");
  expect(submittedDraft("source", "a different message")).toBeUndefined();
});

const transitions = [
  "disconnect",
  "reconnect",
  "replace connection",
  "trust change",
  "A to B",
  "A to B to A",
  "A to B to C",
  "close project",
] as const;
async function transition(change: (typeof transitions)[number]) {
  if (change !== "replace connection") disconnect();
  if (change.startsWith("A to B")) setProject("/project-b");
  if (change === "trust change")
    useProject.setState({ project: { root: "/project-a", trusted: false } as ProjectInfo });
  if (change === "close project") setProject(null);
  backend.tasks = [task("current", useProject.getState().project?.root ?? "")];
  if (change !== "disconnect" && change !== "close project") await connect();
  if (change === "A to B to A" || change === "A to B to C") {
    disconnect();
    setProject(change === "A to B to A" ? "/project-a" : "/project-c");
    backend.tasks = [task("current", useProject.getState().project!.root)];
    await connect();
  }
  updateDraft({ projectRoot: "/current/member", provider: "current-agent", config: { model: "current-model" } });
  updateComposer(HOME, {
    text: "current project draft",
    files: [{ path: "/current/next.ts", rel: "next.ts", attached: true }],
    images: [{ mimeType: "image/png", data: "next", name: "next.png" }],
  });
  useAgents.setState({ history: ["current history"], docked: "current", homeOpen: true, lastTask: "current" });
}

const paths = [
  { name: "create local task", create: true, run: () => startTask("local"), mock: backend.create, turns: null },
  { name: "create worktree task", create: true, run: () => startTask("worktree"), mock: backend.create, turns: null },
  { name: "fork entire task", create: false, run: () => forkTask("source", null), mock: backend.fork, turns: null },
  { name: "fork selected turns", create: false, run: () => forkTask("source", 2), mock: backend.fork, turns: 2 },
];

describe.each(paths)("$name project ownership", (path) => {
  function begin() {
    const response = deferred();
    path.mock.mockReturnValueOnce(response.promise);
    return { ...response, pending: path.run() };
  }

  it.each(["editor", "toolWindow"] as const)("opens a successful task in the current %s", async (location) => {
    useAgents.setState({ sessionLocation: location });
    const response = begin();
    expect(path.mock).toHaveBeenCalledTimes(1);
    if (path.create)
      expect(backend.create).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: { text: "submitted in A", files: [], images: [] },
        }),
      );
    else expect(backend.fork).toHaveBeenCalledWith("source", path.turns);
    response.resolve(ok(task("completed")));
    await response.pending;
    expect(useAgents.getState().tasks.get("completed")).toEqual(task("completed"));
    if (location === "editor") {
      expect(backend.open).toHaveBeenCalledWith(
        { kind: SESSION_KIND, key: sessionKey("completed"), data: { task: "completed", title: "completed" } },
        { focus: true },
      );
    } else {
      expect(useAgents.getState().docked).toBe("completed");
      expect(backend.show).toHaveBeenCalledWith(TOOL_WINDOW, true);
      expect(backend.open).not.toHaveBeenCalled();
    }
    expect(composerDraft(HOME).text).toBe(path.create ? "" : "submitted in A");
    expect(useAgents.getState().history).toEqual(path.create ? ["submitted in A"] : []);
  });

  it.each(transitions)("ignores a successful reply after %s", async (change) => {
    const response = begin();
    await transition(change);
    const current = useAgents.getState();
    response.resolve(ok(task("old-task")));
    await response.pending;
    expect(useAgents.getState()).toBe(current);
    expect(backend.open).not.toHaveBeenCalled();
    expect(backend.close).not.toHaveBeenCalled();
    expect(backend.show).not.toHaveBeenCalled();
  });

  it("leaves a current task with a colliding id and its conversation untouched", async () => {
    const response = begin();
    await transition("A to B");
    const currentTask = { ...task("completed", "/project-b"), title: "B's task" };
    useAgents.setState({
      tasks: new Map([[currentTask.id, currentTask]]),
      entries: new Map([[currentTask.id, [{ type: "agent", text: "B's conversation" }]]]),
    });
    const current = useAgents.getState();
    response.resolve(ok(task("completed")));
    await response.pending;
    expect(useAgents.getState()).toBe(current);
    expect(backend.open).not.toHaveBeenCalled();
  });

  it.each([false, true])("preserves state on command failure (switched project=%s)", async (switched) => {
    const response = begin();
    if (switched) await transition("A to B");
    const current = useAgents.getState();
    const failure = switched
      ? expect(response.pending).resolves.toBeUndefined()
      : expect(response.pending).rejects.toThrow("operation failed");
    response.resolve({ status: "error", error: { kind: "internal", message: "operation failed" } });
    await failure;
    expect(useAgents.getState()).toBe(current);
    expect(backend.open).not.toHaveBeenCalled();
    expect(backend.close).not.toHaveBeenCalled();
  });

  it.each([false, true])("preserves state on transport failure (switched project=%s)", async (switched) => {
    const response = begin();
    if (switched) await transition("A to B");
    const current = useAgents.getState();
    const failure = switched
      ? expect(response.pending).resolves.toBeUndefined()
      : expect(response.pending).rejects.toThrow("connection lost");
    response.reject(new Error("connection lost"));
    await failure;
    expect(useAgents.getState()).toBe(current);
    expect(backend.open).not.toHaveBeenCalled();
    expect(backend.close).not.toHaveBeenCalled();
  });

  it("keeps task and conversation events that arrived before the same-project reply", async () => {
    const response = begin();
    const newer = { ...task("completed"), title: "Newer title", status: "running" as const };
    useAgents.setState({
      tasks: new Map([[newer.id, newer]]),
      entries: new Map([[newer.id, [{ type: "agent", text: "new entry" }]]]),
    });
    response.resolve(ok(task("completed")));
    await response.pending;
    expect(useAgents.getState().tasks.get(newer.id)).toBe(newer);
    expect(useAgents.getState().entries.get(newer.id)).toEqual([{ type: "agent", text: "new entry" }]);
  });

  it.each(["old first", "new first"])(
    "accepts only the new project's request when acknowledgements arrive %s",
    async (order) => {
      const old = begin();
      await transition("A to B");
      const current = begin();
      const finishOld = async () => {
        old.resolve(ok(task("old-task")));
        await old.pending;
      };
      const finishCurrent = async () => {
        current.resolve(ok(task("new-task", "/project-b")));
        await current.pending;
      };
      if (order === "old first") {
        await finishOld();
        await finishCurrent();
      } else {
        await finishCurrent();
        await finishOld();
      }
      expect([...useAgents.getState().tasks.keys()]).toEqual(["current", "new-task"]);
      expect(useAgents.getState().lastTask).toBe("new-task");
      expect(backend.open).toHaveBeenCalledTimes(1);
      expect(backend.open).toHaveBeenCalledWith(expect.objectContaining({ key: sessionKey("new-task") }), {
        focus: true,
      });
      expect(useAgents.getState().history).toEqual(
        path.create ? ["current project draft", "current history"] : ["current history"],
      );
    },
  );

  it.each(["first then second", "second then first"])(
    "keeps both legitimate same-project requests (%s)",
    async (order) => {
      const first = begin();
      const second = begin();
      const finishFirst = async () => {
        first.resolve(ok(task("first")));
        await first.pending;
      };
      const finishSecond = async () => {
        second.resolve(ok(task("second")));
        await second.pending;
      };
      if (order === "first then second") {
        await finishFirst();
        await finishSecond();
      } else {
        await finishSecond();
        await finishFirst();
      }
      expect(useAgents.getState().tasks.has("first")).toBe(true);
      expect(useAgents.getState().tasks.has("second")).toBe(true);
      expect(backend.open).toHaveBeenCalledTimes(2);
    },
  );
});

describe.each(paths.filter((path) => path.create))("$name after closing Home", (path) => {
  async function waitingForClose() {
    const closing = deferred();
    backend.close.mockReturnValueOnce(closing.promise);
    backend.create.mockResolvedValueOnce(ok(task("completed")));
    const pending = path.run();
    await vi.waitFor(() => expect(backend.close).toHaveBeenCalledWith(HOME_KEY));
    return { ...closing, pending };
  }

  it.each(transitions)("does not navigate after %s while the page is closing", async (change) => {
    const closing = await waitingForClose();
    await transition(change);
    const current = useAgents.getState();
    closing.resolve(true);
    await closing.pending;
    expect(useAgents.getState()).toBe(current);
    expect(backend.open).not.toHaveBeenCalled();
    expect(backend.show).not.toHaveBeenCalled();
    expect(backend.close).toHaveBeenCalledTimes(1);
  });

  it.each(transitions)("does not surface an old close failure after %s", async (change) => {
    const closing = await waitingForClose();
    await transition(change);
    const current = useAgents.getState();
    const done = expect(closing.pending).resolves.toBeUndefined();
    closing.reject(new Error("old close failed"));
    await done;
    expect(useAgents.getState()).toBe(current);
    expect(backend.open).not.toHaveBeenCalled();
    expect(backend.show).not.toHaveBeenCalled();
  });

  it("still navigates after closing when only settings or another composer changed", async () => {
    const closing = await waitingForClose();
    updateDraft({ config: { model: "different" } });
    updateComposer("other", { text: "another conversation" });
    closing.resolve(true);
    await closing.pending;
    expect(backend.open).toHaveBeenCalledWith(expect.objectContaining({ key: sessionKey("completed") }), {
      focus: true,
    });
    expect(composerDraft("other").text).toBe("another conversation");
  });

  it("respects a cancelled close", async () => {
    const closing = await waitingForClose();
    closing.resolve(false);
    await closing.pending;
    expect(backend.open).not.toHaveBeenCalled();
    expect(useAgents.getState().tasks.has("completed")).toBe(true);
  });

  it("does not navigate when closing fails", async () => {
    const closing = await waitingForClose();
    const failure = expect(closing.pending).rejects.toThrow("could not close");
    closing.reject(new Error("could not close"));
    await failure;
    expect(backend.open).not.toHaveBeenCalled();
    expect(useAgents.getState().tasks.has("completed")).toBe(true);
  });

  it("opens the task when the editor service has no close operation", async () => {
    backend.closeAvailable = false;
    backend.create.mockResolvedValueOnce(ok(task("completed")));
    await path.run();
    expect(backend.open).toHaveBeenCalledWith(expect.objectContaining({ key: sessionKey("completed") }), {
      focus: true,
    });
  });

  it("keeps the workspace member selected for the request", async () => {
    const root = "/workspace/member-a";
    const result = task("completed", root);
    backend.create.mockResolvedValueOnce(ok(result));
    await startTask(path.name === "create worktree task" ? "worktree" : "local", root);
    expect(backend.create).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: root }));
    expect(useAgents.getState().tasks.get(result.id)).toEqual(result);
    expect(backend.open).toHaveBeenCalledWith(expect.objectContaining({ key: sessionKey(result.id) }), { focus: true });
  });
});

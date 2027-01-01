import { conversationOf } from "@/test/conversation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { AgentEntry, AgentEvent, AgentProvider_Serialize, AgentTask } from "@/bindings";
import {
  dropOnEditor,
  menuGroupItems,
  useContributions,
  useEditorTabTitles,
  type EditorInput,
  type OpenEditorTab,
} from "@/workbench/contributions";
import { AgentsView } from "./AgentsView";
import { AgentsStatus } from "./AgentsStatus";
import { activate } from "./index";
import { chainNeighbour, loadSide } from "@/features/vcs/diffInput";
import { taskActions } from "./taskActions";
import { openChangeDiff } from "./session/ChangesTab";
import { registerActions } from "@/platform/actions";
import * as actions from "@/platform/actions";
import { getContext } from "@/platform/context";
import { setLocale } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { commands } from "@/platform/ipc";
import { deferred } from "@/test/deferred";
import feedbackStyles from "@/ui/Feedback.module.css";
import agentsStyles from "./Agents.module.css";
import { CHANGES_KIND, changesKey, compareKey, SESSION_KIND, sessionKey, TASK_DRAG, taskAttentionTone } from "./model";
import {
  HOME,
  connect,
  disconnect,
  flushComposerDrafts,
  loadEntries,
  loadSavedComposerDrafts,
  dockTask,
  markVisible,
  openHome,
  openTask,
  refreshChanges,
  refreshProviders,
  runQuietly,
  setSessionLocation,
  undockTask,
  updateComposer,
  useAgents,
} from "./store";

const playSound = vi.hoisted(() => vi.fn());
vi.mock("@/platform/sound", async (original) => ({
  ...(await original<typeof import("@/platform/sound")>()),
  playSound,
}));

const backend = vi.hoisted(() => ({
  active: null as EditorInput | null,
  tabs: [] as OpenEditorTab[],
  channel: null as { onmessage: (event: AgentEvent) => void } | null,
  tasks: [] as AgentTask[],
  entries: null as Promise<AgentEntry[]> | null,
  notify: vi.fn(),
  openInput: vi.fn(),
  closeInput: vi.fn(),
  showToolWindow: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = () => {};
  },
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ listen: async () => () => {} }),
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
    agentBaseText: async (_task: string, path: string, view: string | null) => ({
      status: "ok",
      data: view === "lastTurn" ? `before the last turn: ${path}` : `base of ${path}`,
    }),
    get agentConversation() {
      return conversationOf(this.agentEntries);
    },
    agentEntries: async () => ({ status: "ok", data: await backend.entries }),
  },
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({
    openInput: backend.openInput,
    closeInput: backend.closeInput,
    activeInput: () => backend.active,
    openTabs: () => backend.tabs,
  }),
  toolWindowService: () => ({ show: backend.showToolWindow }),
  notifications: () => ({ notify: backend.notify }),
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
const reply = (id = "one", text = "New reply") =>
  emit({ type: "entry", task: id, subagent: null, index: 0, entry: { type: "agent", text } });
const finished = (id = "one") => {
  emit({ type: "task", task: { ...task(id, "ready"), unread: true } });
  emit({ type: "attention", task: id, eventId: `${id}:finished:1`, reason: "finished" });
};
const visible: Array<() => void> = [];
let disposeActions: () => void;
const show = (id = "one") => {
  let hide!: () => void;
  act(() => {
    hide = markVisible(id);
  });
  visible.push(hide);
  return () => visible.splice(visible.indexOf(hide), 1)[0]!();
};

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  disconnect();
  disposeActions = registerActions(taskActions);
  backend.active = null;
  backend.tabs = [];
  useAgents.setState({ sessionLocation: "editor" });
  localStorage.clear();
  backend.tasks = [task("one"), task("two", "ready")];
  await connect();
});
afterEach(() => {
  visible.splice(0).forEach((hide) => hide());
  disposeActions();
  disconnect();
  vi.restoreAllMocks();
});

it("keeps a prompt rewrite off the task list and status bar while awaiting the reply", () => {
  const release = runQuietly("one");
  try {
    emit({ type: "task", task: { ...task("one"), title: "Rewrite the prompt" } });
    render(
      <>
        <AgentsView />
        <AgentsStatus />
      </>,
    );
    expect(useAgents.getState().tasks.get("one")?.status).toBe("running");
    // The panel and the all-projects section both list this project's tasks, so the panel's
    // own tree is what this asserts on.
    const tree = within(screen.getByRole("tree", { name: "Agent tasks" }));
    expect(tree.getByText("two")).toBeVisible();
    expect(tree.queryByText("Rewrite the prompt")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "1 running" })).not.toBeInTheDocument();
  } finally {
    act(release);
  }
});

it.each(["before", "after"])("ignores late replies when a cancelled rewrite is released %s removal", (when) => {
  const release = runQuietly("one");
  if (when === "before") release();
  emit({ type: "removed", id: "one" });
  if (when === "after") release();
  finished();
  expect(useAgents.getState().tasks.has("one")).toBe(false);
  expect(useAgents.getState().tasks.has("two")).toBe(true);
  expect(useAgents.getState().unread.size).toBe(0);
  expect(backend.notify).not.toHaveBeenCalled();
});

it("drops a comparison's composer draft once its last attempt is deleted", () => {
  const batch = (index: number) => ({ id: "b1", role: "attempt" as const, index, count: 2 });
  emit({ type: "task", task: { ...task("a1", "ready"), batch: batch(0) } });
  emit({ type: "task", task: { ...task("a2", "ready"), batch: batch(1) } });
  act(() => updateComposer(compareKey("b1"), { text: "compare this" }));
  emit({ type: "removed", id: "a1" });
  expect(useAgents.getState().composers.has(compareKey("b1"))).toBe(true);
  emit({ type: "removed", id: "a2" });
  expect(useAgents.getState().composers.has(compareKey("b1"))).toBe(false);
});

it("keeps the window awake while a composer holds unsent images, also after switching projects", () => {
  const image = { inlineNumber: 1, name: null, mimeType: "image/png", data: "png" };
  const dispose = activate();
  try {
    expect(getContext().unsentAgentImages).toBe(false);
    act(() => updateComposer("one", { text: "look [Image #1]", images: [image] }));
    expect(getContext().unsentAgentImages).toBe(true);
    // Another project in this window: the draft stays in memory, so it still counts.
    act(() => disconnect());
    expect(getContext().unsentAgentImages).toBe(true);
    act(() => updateComposer("one", { text: "look " }));
    expect(getContext().unsentAgentImages).toBe(false);
  } finally {
    dispose();
  }
});

it("drops a deleted task's draft that another project's window still holds", () => {
  const image = { inlineNumber: 1, name: null, mimeType: "image/png", data: "png" };
  const dispose = activate();
  try {
    act(() => updateComposer("one", { text: "look [Image #1]", images: [image] }));
    act(() => updateComposer("edit:one:2", { text: "[Image #1]", images: [image] }));
    act(() => updateComposer("two", { text: "keep [Image #1]", images: [image] }));
    act(() => disconnect());
    const removedElsewhere = (newValue: string) =>
      act(() => window.dispatchEvent(new StorageEvent("storage", { key: "openidea.agents.removed.v1", newValue })));
    removedElsewhere(JSON.stringify({ keys: ["unrelated"], at: 1 }));
    expect(useAgents.getState().composers.has("one")).toBe(true);
    removedElsewhere(JSON.stringify({ keys: ["one"], at: 2 }));
    expect(useAgents.getState().composers.has("one")).toBe(false);
    expect(useAgents.getState().composers.has("edit:one:2")).toBe(false);
    flushComposerDrafts();
    expect(loadSavedComposerDrafts().has("one")).toBe(false);
    expect(loadSavedComposerDrafts().has("two")).toBe(true);
    expect(getContext().unsentAgentImages).toBe(true);
    removedElsewhere(JSON.stringify({ keys: ["two"], at: 3 }));
    expect(getContext().unsentAgentImages).toBe(false);
  } finally {
    dispose();
  }
});

it("tells the other windows which drafts a deletion leaves unreachable", () => {
  const batch = (index: number) => ({ id: "b1", role: "attempt" as const, index, count: 2 });
  emit({ type: "task", task: { ...task("a1", "ready"), batch: batch(0) } });
  emit({ type: "task", task: { ...task("a2", "ready"), batch: batch(1) } });
  const sent = () => JSON.parse(localStorage.getItem("openidea.agents.removed.v1") ?? "{}").keys;
  emit({ type: "removed", id: "a1" });
  expect(sent()).toEqual(["a1"]);
  emit({ type: "removed", id: "a2" });
  expect(sent()).toEqual(["a2", compareKey("b1")]);
});

describe("agent tab titles", () => {
  it("refreshes restored tab titles when tasks finish loading", async () => {
    disconnect();
    const revision = useEditorTabTitles.getState().revision;
    backend.tasks = [{ ...task("one"), title: "Saved rename" }];
    await connect();
    expect(useAgents.getState().tasks.get("one")?.title).toBe("Saved rename");
    expect(useEditorTabTitles.getState().revision).toBe(revision + 1);
  });

  it("refreshes tabs when the agent list changes their logo, and only then", async () => {
    useAgents.setState({ tasks: new Map([["one", { ...task("one"), provider: "mine" }]]), providers: [] });
    const list = vi.spyOn(commands, "agentProviders");
    const provide = async (url: string | null) => {
      const icon = { file: "/mine.svg", fileDark: null, url, urlDark: null, registryUrl: null };
      list.mockResolvedValueOnce({ status: "ok", data: [{ id: "mine", icon } as AgentProvider_Serialize] });
      const revision = useEditorTabTitles.getState().revision;
      await refreshProviders();
      return useEditorTabTitles.getState().revision - revision;
    };
    expect(await provide("data:image/png;base64,AAAA")).toBe(1);
    expect(await provide("data:image/png;base64,AAAA")).toBe(0);
    expect(await provide(null)).toBe(1);
    list.mockRestore();
  });

  it("refreshes titles for user and provider renames, but not unchanged task updates", () => {
    const revision = useEditorTabTitles.getState().revision;
    emit({ type: "task", task: { ...task("one"), title: "User rename" } });
    expect(useEditorTabTitles.getState().revision).toBe(revision + 1);
    emit({ type: "task", task: { ...task("one"), title: "User rename", updatedMs: 1 } });
    expect(useEditorTabTitles.getState().revision).toBe(revision + 1);
    emit({ type: "task", task: { ...task("two", "ready"), title: "Provider title" } });
    expect(useEditorTabTitles.getState().revision).toBe(revision + 2);
  });
});

describe("in-flight change reads", () => {
  it.each(["project switch", "removal", "cache eviction"])(
    "drops stale results and queued reads on %s",
    async (why) => {
      const reply = deferred<Awaited<ReturnType<typeof commands.agentChanges>>>();
      const reads = vi.spyOn(commands, "agentChanges").mockImplementationOnce(() => reply.promise);
      const first = refreshChanges("one");
      const next = refreshChanges("one");
      if (why === "project switch") {
        disconnect();
        await connect(); // Same id in the new project.
      } else if (why === "removal") {
        emit({ type: "removed", id: "one" });
        emit({ type: "task", task: task("one") });
      } else {
        emit({ type: "task", task: task("one", "archived") }); // Not open: drops its cache.
      }
      reply.resolve({ status: "ok", data: [] });
      await Promise.all([first, next]);
      expect(reads).toHaveBeenCalledTimes(1);
      expect(useAgents.getState().changes.has("one")).toBe(false);
      await refreshChanges("one");
      expect(useAgents.getState().changes.has("one")).toBe(true);
    },
  );

  it("honors a fresh request after eviction without overlapping the obsolete read", async () => {
    const stale = deferred<Awaited<ReturnType<typeof commands.agentChanges>>>();
    const reads = vi.spyOn(commands, "agentChanges").mockImplementationOnce(() => stale.promise);
    const first = refreshChanges("one");
    const abandoned = refreshChanges("one");
    emit({ type: "task", task: task("one", "archived") });
    const reopened = refreshChanges("one");
    expect(reads).toHaveBeenCalledTimes(1);
    stale.resolve({ status: "ok", data: [] });
    await Promise.all([first, abandoned, reopened]);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(useAgents.getState().changes.has("one")).toBe(true);
  });
});

describe("agent unread activity", () => {
  it.each([false, true])("waits for completion before marking a streaming reply unread (cached: %s)", (cached) => {
    if (cached) useAgents.setState({ entries: new Map([["one", []]]) });
    reply("one", "Working");
    emit({ type: "append", task: "one", subagent: null, index: 0, from: 7, text: " on it" });
    if (cached) expect(useAgents.getState().entries.get("one")).toEqual([{ type: "agent", text: "Working on it" }]);
    else expect(useAgents.getState().entries.has("one")).toBe(false);
    expect(useAgents.getState().unread.size).toBe(0);
    expect(backend.notify).not.toHaveBeenCalled();

    finished();
    expect([...useAgents.getState().unread]).toEqual(["one"]);
    expect(backend.notify).toHaveBeenCalledTimes(1);
  });

  it("plays the event's own sound and silences its notification, unless it is muted or in view", () => {
    const settings = useProject.getState().settings;
    const withMuted = (muted: { id: string }[]) =>
      useProject.setState({
        settings: { ...settings, notifications: { agentSounds: { finished: "chime" }, muted } } as typeof settings,
      });
    try {
      withMuted([]);
      finished();
      expect(playSound).toHaveBeenCalledExactlyOnceWith("chime");
      expect(backend.notify).toHaveBeenLastCalledWith(expect.objectContaining({ silent: true }));

      emit({ type: "attention", task: "one", eventId: "one:input:1", reason: "input" });
      expect(backend.notify).toHaveBeenLastCalledWith(expect.objectContaining({ silent: false }));

      withMuted([{ id: "agent:one" }]);
      emit({ type: "attention", task: "one", eventId: "one:finished:2", reason: "finished" });
      withMuted([]);
      show();
      emit({ type: "attention", task: "one", eventId: "one:finished:3", reason: "finished" });
      expect(playSound).toHaveBeenCalledTimes(1);
    } finally {
      useProject.setState({ settings });
    }
  });

  it.each([
    ["finished", "ready"],
    ["input", "needsInput"],
    ["failed", "failed"],
    ["failed", "limited"],
  ] as const)("marks background attention %s unread", (reason, status) => {
    emit({ type: "task", task: task("one", status) });
    emit({ type: "attention", task: "one", eventId: `one:${reason}:1`, reason });
    expect(useAgents.getState().unread.has("one")).toBe(true);
    expect(backend.notify).toHaveBeenCalledTimes(1);
    show();
    emit({ type: "attention", task: "one", eventId: `one:${reason}:2`, reason });
    expect(useAgents.getState().unread.size).toBe(0);
    expect(backend.notify).toHaveBeenCalledTimes(1);
  });

  it("passes the task's agent icon on attention notifications", () => {
    useAgents.setState({
      providers: [
        {
          id: "copilot-work",
          name: "Copilot Work",
          base: "copilot",
          command: "copilot",
          program: "copilot",
          args: [],
          defaultProgram: null,
          defaultArgs: [],
          loginHint: null,
          commandOverridden: false,
          commandEditable: true,
          commandReadOnlyReason: null,
          installed: true,
          env: {},
          commands: [],
          config: [],
          source: { kind: "custom" },
        },
      ],
    });
    const cases: Array<{
      id: string;
      patch: Partial<AgentTask>;
      reason: "finished" | "input" | "failed";
      level: "info" | "error";
      icon: string;
    }> = [
      {
        id: "n-copilot",
        patch: { provider: "copilot", status: "ready" },
        reason: "finished",
        level: "info",
        icon: "agent-copilot",
      },
      {
        id: "n-claude",
        patch: { provider: "claude", status: "needsInput" },
        reason: "input",
        level: "info",
        icon: "agent-claude",
      },
      {
        id: "n-codex",
        patch: { provider: "codex", status: "failed", error: "Rate limit" },
        reason: "failed",
        level: "error",
        icon: "agent-codex",
      },
      {
        id: "n-copy",
        patch: { provider: "copilot-work", status: "ready" },
        reason: "finished",
        level: "info",
        icon: "agent-copilot",
      },
      {
        id: "n-swarm",
        patch: { provider: "claude", status: "ready", swarm: { swarmId: "s1", member: "coordinator" } },
        reason: "finished",
        level: "info",
        icon: "swarm",
      },
      {
        id: "n-custom",
        patch: { provider: "unknown-agent", status: "failed" },
        reason: "failed",
        level: "error",
        icon: "toolwindow-agents",
      },
    ];
    for (const c of cases) {
      backend.notify.mockClear();
      emit({ type: "task", task: { ...task(c.id), ...c.patch } });
      emit({ type: "attention", task: c.id, eventId: `${c.id}:${c.reason}:1`, reason: c.reason });
      expect(backend.notify).toHaveBeenCalledWith(expect.objectContaining({ level: c.level, icon: c.icon }));
    }
  });

  it("leaves a swarm member's finished turn to its coordinator, but asks and failures still notify", () => {
    const member = { ...task("member", "ready"), swarm: { swarmId: "s1", member: "reviewer" } };
    emit({ type: "task", task: member });
    emit({ type: "attention", task: "member", eventId: "member:finished:1", reason: "finished" });
    expect(backend.notify).not.toHaveBeenCalled();
    expect(useAgents.getState().unread.has("member")).toBe(true);
    for (const reason of ["input", "failed"] as const) {
      emit({ type: "attention", task: "member", eventId: `member:${reason}:1`, reason });
      expect(backend.notify).toHaveBeenCalled();
      backend.notify.mockClear();
    }
  });

  it("does not notify from status alone once Attention exists", () => {
    emit({ type: "task", task: task("one", "ready") });
    expect(backend.notify).not.toHaveBeenCalled();
    expect(useAgents.getState().unread.has("one")).toBe(false);
  });

  it("keeps the latest usage limits per provider without marking anything unread", () => {
    const fiveHour = (usedPercent: number) => [{ window: "five_hour", usedPercent, resetsMs: null }];
    emit({ type: "limits", provider: "claude", limits: fiveHour(10) });
    emit({ type: "limits", provider: "codex", limits: fiveHour(50), plan: "pro" });
    emit({ type: "limits", provider: "claude", limits: fiveHour(12) });
    expect(useAgents.getState().limits.get("claude")).toEqual(fiveHour(12));
    expect(useAgents.getState().limits.get("codex")).toEqual(fiveHour(50));
    expect(useAgents.getState().limitInfo.get("codex")?.plan).toBe("pro");
    emit({ type: "limits", provider: "codex", task: "a", model: "m", limits: fiveHour(60) });
    expect(useAgents.getState().limits.get("codex")).toEqual(fiveHour(50));
    emit({ type: "limits", provider: "codex", limits: [] });
    expect([...useAgents.getState().limits.keys()]).toEqual(["claude"]);
    expect(useAgents.getState().limits.has("codex")).toBe(false);
    expect(useAgents.getState().limitInfo.has("codex")).toBe(false);
    expect(useAgents.getState().unread.size).toBe(0);
  });

  it("keeps transcript entries and subagent activity from raising unread on their own", () => {
    const entries: AgentEntry[] = [
      { type: "user", text: "Do this", attachments: [] },
      { type: "thought", text: "Thinking" },
      { type: "agent", text: " " },
      { type: "permission", id: 1, title: "Run command", options: [], chosen: null },
      { type: "error", message: "Retrying" },
    ];
    for (const entry of entries) emit({ type: "entry", task: "one", subagent: null, index: 0, entry });
    emit({ type: "entry", task: "one", subagent: "child", index: 0, entry: { type: "agent", text: "Working" } });
    emit({ type: "task", task: { ...task("one"), title: "Renamed" } });
    expect(useAgents.getState().unread.size).toBe(0);
  });

  it("clears only the viewed task and keeps reading while either split shows it", () => {
    finished();
    finished("two");
    const hide = show();
    show();
    hide();
    finished();
    expect([...useAgents.getState().unread]).toEqual(["two"]);
    expect(backend.notify).toHaveBeenCalledTimes(2);
  });

  it("keeps a visible session unread while the window is unfocused, then clears on focus", () => {
    vi.mocked(document.hasFocus).mockReturnValue(false);
    finished();
    show();
    expect(useAgents.getState().unread.has("one")).toBe(true);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    fireEvent(window, new Event("focus"));
    expect(useAgents.getState().unread.size).toBe(0);
    finished();
    expect(useAgents.getState().unread.size).toBe(0);
  });

  it("does not read hidden windows and removes focus listeners when the session closes", () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const hide = show();
    finished();
    fireEvent(window, new Event("focus"));
    expect(useAgents.getState().unread.has("one")).toBe(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    expect(useAgents.getState().unread.size).toBe(0);
    hide();
    finished();
    fireEvent(window, new Event("focus"));
    expect(useAgents.getState().unread.has("one")).toBe(true);
  });

  it("cleans up archived and deleted tasks, ignores late replies, and resets on project switch", async () => {
    finished();
    finished("two");
    emit({ type: "task", task: task("one", "archived") });
    reply();
    expect([...useAgents.getState().unread]).toEqual(["two"]);
    emit({ type: "removed", id: "two" });
    reply("two");
    expect(useAgents.getState().unread.size).toBe(0);
    emit({ type: "task", task: task("one") });
    finished();
    const oldChannel = backend.channel!;
    disconnect();
    backend.tasks = [task("other")];
    await connect();
    oldChannel.onmessage({ type: "task", task: task("one", "ready") });
    expect(useAgents.getState().unread.size).toBe(0);
    expect([...useAgents.getState().tasks.keys()]).toEqual(["other"]);
  });

  it("evicts entries, subagent entries, changes, and scroll positions when a task is removed or archived", () => {
    backend.tabs = [
      {
        input: { kind: SESSION_KIND, key: sessionKey("open"), data: { task: "open" } },
        title: "open",
        icon: "toolwindow-agents",
        lastActive: 1,
      },
    ];
    useAgents.setState((s) => ({
      tasks: new Map(s.tasks).set("two", task("two", "ready")).set("open", task("open", "ready")),
      entries: new Map(s.entries)
        .set("one", [{ type: "agent", text: "Answer one" }])
        .set("one/child", [{ type: "agent", text: "Child one" }])
        .set("one1", [{ type: "agent", text: "Answer one1" }])
        .set("two", [{ type: "agent", text: "Answer two" }])
        .set("open", [{ type: "agent", text: "Answer open" }]),
      changes: new Map(s.changes)
        .set("one", [
          { path: "a.ts", relPath: "a.ts", oldPath: null, repo: null, kind: "modified", added: 1, removed: 0 },
        ])
        .set("two", [
          { path: "b.ts", relPath: "b.ts", oldPath: null, repo: null, kind: "modified", added: 1, removed: 0 },
        ]),
      groupedChanges: new Map(s.groupedChanges)
        .set("one", { uncommitted: [], commits: [] })
        .set("two", { uncommitted: [], commits: [] }),
      scrollPositions: new Map(s.scrollPositions)
        .set("one", { top: 100, stick: false })
        .set("one/child", { top: 50, stick: false }),
    }));
    emit({ type: "removed", id: "one" });
    const afterRemoved = useAgents.getState();
    expect(afterRemoved.entries.has("one")).toBe(false);
    expect(afterRemoved.entries.has("one/child")).toBe(false);
    expect(afterRemoved.changes.has("one")).toBe(false);
    expect(afterRemoved.groupedChanges.has("one")).toBe(false);
    expect(afterRemoved.scrollPositions.has("one")).toBe(false);
    expect(afterRemoved.scrollPositions.has("one/child")).toBe(false);
    expect(afterRemoved.entries.has("one1")).toBe(true);
    expect(afterRemoved.entries.has("two")).toBe(true);

    emit({ type: "task", task: task("two", "archived") });
    const afterArchived = useAgents.getState();
    expect(afterArchived.entries.has("two")).toBe(false);
    expect(afterArchived.changes.has("two")).toBe(false);
    expect(afterArchived.groupedChanges.has("two")).toBe(false);

    // Archiving an open task requests closing its tab; its entries drop once the tab closes.
    emit({ type: "task", task: task("open", "archived") });
    expect(backend.closeInput).toHaveBeenCalledWith(sessionKey("open"));
    expect(useAgents.getState().entries.has("open")).toBe(true);
    backend.tabs = [];
    const dispose = activate();
    try {
      const sessionKind = useContributions.getState().editorKinds.get(SESSION_KIND);
      sessionKind?.onClose?.({ kind: SESSION_KIND, key: sessionKey("open"), data: { task: "open" } });
      expect(useAgents.getState().entries.has("open")).toBe(false);
    } finally {
      dispose();
    }
  });

  it("closes an archived task's session and changes tabs, clears active references, and leaves reopened archived tasks open", async () => {
    backend.tabs = [
      {
        input: { kind: SESSION_KIND, key: sessionKey("one"), data: { task: "one" } },
        title: "one",
        icon: "toolwindow-agents",
        lastActive: 1,
      },
      {
        input: { kind: CHANGES_KIND, key: changesKey("one"), data: { task: "one" } },
        title: "Changes: one",
        icon: "diff",
        lastActive: 2,
      },
    ];
    useAgents.setState({ lastTask: "one", lastComposer: "one" });
    emit({ type: "task", task: task("one", "archived") });
    expect(backend.closeInput).toHaveBeenCalledWith(sessionKey("one"));
    await vi.waitFor(() => expect(backend.closeInput).toHaveBeenCalledWith(changesKey("one")));
    expect(useAgents.getState().lastTask).toBeNull();
    expect(useAgents.getState().lastComposer).toBe(HOME);

    // Subsequent updates on an already-archived task (e.g. reopened from Archived) do not close it again.
    backend.closeInput.mockClear();
    emit({ type: "task", task: { ...task("one", "archived"), title: "Renamed" } });
    expect(backend.closeInput).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "releases the previously docked task when another task or New Task replaces it (via New Task: %s)",
    (viaHome) => {
      setSessionLocation("toolWindow");
      const tasks = new Map<string, AgentTask>();
      const entries = new Map<string, AgentEntry[]>();
      for (let i = 1; i <= 7; i++) {
        const id = `D${i}`;
        tasks.set(id, task(id, "ready"));
        entries.set(id, [{ type: "agent", text: `Reply ${id}` }]);
      }
      useAgents.setState({ tasks, entries });
      for (let i = 1; i <= 7; i++) {
        if (viaHome) openHome();
        openTask(`D${i}`);
      }
      const state = useAgents.getState();
      expect(state.docked).toBe("D7");
      expect(state.entries.has("D1")).toBe(false);
      expect(state.entries.has("D7")).toBe(true);
      expect(state.entries.size).toBe(6); // D7 docked + 5 most recently un-docked (D2..D6)
    },
  );
});

describe("agent unread indicators", () => {
  it.each<[string, Partial<AgentTask>, boolean, ReturnType<typeof taskAttentionTone>]>([
    ["finished and unread", { status: "ready" }, true, "success"],
    ["finished and read", { status: "ready" }, false, null],
    ["needs input", { status: "needsInput" }, true, "warning"],
    ["failed", { status: "failed" }, true, "danger"],
    ["usage limited", { status: "limited" }, true, "danger"],
    ["interrupted", { status: "ready", interrupted: { reason: "windowClose", atMs: 1 } }, true, "warning"],
    [
      "waiting for network",
      {
        status: "running",
        retry: { attempt: 1, maxRetries: null, retryAtMs: null, error: null, deadlineMs: 2 },
      },
      true,
      "warning",
    ],
    ["running", { status: "running" }, true, null],
    ["starting", { status: "starting" }, true, null],
    ["archived", { status: "archived" }, true, null],
  ])("maps %s to its attention tone", (_name, overrides, unread, expected) => {
    expect(taskAttentionTone({ ...task("one"), ...overrides }, unread)).toBe(expected);
  });

  it("shows a success dot on the task and a clickable blue status count even when all tasks are idle", () => {
    emit({ type: "task", task: task("one", "ready") });
    emit({ type: "attention", task: "one", eventId: "one:finished:1", reason: "finished" });
    render(
      <>
        <AgentsView />
        <AgentsStatus />
      </>,
    );
    expect(screen.getByRole("status", { name: "Ready" })).toHaveClass(feedbackStyles["tone-success"]!);
    expect(screen.getByRole("button", { name: "1 unread" }).querySelector(`.${agentsStyles.unreadDot}`)).toHaveClass(
      agentsStyles.unreadDot!,
    );
    fireEvent.click(screen.getByRole("button", { name: "1 unread" }));
    expect(backend.openInput).toHaveBeenCalledWith(expect.objectContaining({ data: { task: "one", title: "one" } }), {
      focus: true,
    });
    show();
    expect(screen.queryByRole("status", { name: "Ready" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /unread/ })).not.toBeInTheDocument();
  });

  it.each<[string, Partial<AgentTask>, string, string]>([
    ["needs input", { status: "needsInput" }, "Needs input", "tone-warning"],
    ["failed", { status: "failed" }, "Failed", "tone-danger"],
    ["limited", { status: "limited" }, "Usage limit", "tone-danger"],
    ["interrupted", { status: "ready", interrupted: { reason: "quit", atMs: 1 } }, "Interrupted", "tone-warning"],
  ])("uses the %s outcome tone in the Agents list", (_name, overrides, label, toneClass) => {
    emit({ type: "task", task: { ...task("one"), ...overrides } });
    act(() => useAgents.setState((s) => ({ unread: new Set(s.unread).add("one") })));
    render(<AgentsView />);
    expect(screen.getByRole("status", { name: label })).toHaveClass(feedbackStyles[toneClass]!);
  });

  it("counts unread and needs-input tasks once each in the sidebar badge", () => {
    const dispose = activate();
    try {
      const useBadge = useContributions.getState().toolWindows.get("agents")!.useBadge!;
      function Badge() {
        return <span data-testid="badge">{useBadge()}</span>;
      }
      act(() =>
        useAgents.setState({
          tasks: new Map([task("one", "needsInput"), task("two", "ready")].map((t) => [t.id, t])),
          unread: new Set(["one", "two"]),
        }),
      );
      render(<Badge />);
      expect(screen.getByTestId("badge")).toHaveTextContent("2");
      show("two");
      expect(screen.getByTestId("badge")).toHaveTextContent("1");
      show("one");
      expect(screen.getByTestId("badge")).toHaveTextContent("1");
    } finally {
      act(dispose);
    }
  });
});

describe("docking a conversation in the tool window", () => {
  it("shows the task in the tool window, closing its editor tab, and undocks back to one", async () => {
    act(() => dockTask("one"));
    expect(useAgents.getState().docked).toBe("one");
    expect(backend.showToolWindow).toHaveBeenCalledWith("agents", true);
    expect(backend.closeInput).toHaveBeenCalledWith("agent:one");
    act(() => undockTask());
    expect(useAgents.getState().docked).toBeNull();
    expect(backend.openInput).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "agent-session", key: "agent:one" }),
      { focus: true },
    );
  });

  it("undocks a removed task", async () => {
    act(() => dockTask("one"));
    emit({ type: "removed", id: "one" });
    expect(useAgents.getState().docked).toBeNull();
  });

  it("undocks an archived task and drops its cache without disturbing another docked task", () => {
    useAgents.setState((s) => ({
      tasks: new Map(s.tasks).set("two", task("two", "ready")),
      entries: new Map(s.entries)
        .set("one", [{ type: "agent", text: "Answer one" }])
        .set("two", [{ type: "agent", text: "Answer two" }]),
    }));
    act(() => dockTask("one"));
    // Archiving a different task keeps the currently docked conversation open.
    emit({ type: "task", task: task("two", "archived") });
    expect(useAgents.getState().docked).toBe("one");
    expect(useAgents.getState().entries.has("two")).toBe(false);

    // Archiving the docked task returns the tool window to the task list and evicts its cache.
    emit({ type: "task", task: task("one", "archived") });
    expect(useAgents.getState().docked).toBeNull();
    expect(useAgents.getState().entries.has("one")).toBe(false);
  });

  it("drops a dragged task into the editor: undocking when docked, opening a tab otherwise", () => {
    const dispose = activate();
    const execute = vi.spyOn(actions, "executeAction");
    act(() => dropOnEditor({ type: TASK_DRAG, payload: "two" }));
    expect(execute).toHaveBeenCalledWith("agents.openTaskInEditor", "two");
    expect(useAgents.getState().docked).toBeNull();
    expect(backend.openInput).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "agent-session", key: "agent:two" }),
      { focus: true },
    );
    backend.openInput.mockClear();
    act(() => dockTask("one"));
    act(() => dropOnEditor({ type: TASK_DRAG, payload: "one" }));
    expect(execute).toHaveBeenCalledWith("agents.openTaskInEditor", "one");
    expect(useAgents.getState().docked).toBeNull();
    expect(backend.openInput).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "agent-session", key: "agent:one" }),
      { focus: true },
    );
    dispose();
  });

  it("moves the active session and applies the header choice to every subsequent session", () => {
    backend.active = { kind: "agent-session", key: "agent:two", data: { task: "two" } };
    backend.tabs = ["one", "two"].map((id) => ({
      input: { kind: "agent-session", key: `agent:${id}`, data: { task: id } },
      title: id,
      icon: "toolwindow-agents",
      lastActive: 0,
    }));
    act(() => setSessionLocation("toolWindow"));
    expect(backend.closeInput).toHaveBeenCalledWith("agent:one");
    expect(backend.closeInput).toHaveBeenCalledWith("agent:two");
    expect(useAgents.getState().docked).toBe("two");
    expect(backend.openInput).not.toHaveBeenCalled();
    act(() => openTask("one"));
    expect(useAgents.getState().docked).toBe("one");
    expect(backend.openInput).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem("openidea.agents.sessionLocation.v1")!)).toBe("toolWindow");
    act(() => setSessionLocation("editor"));
    expect(useAgents.getState().docked).toBeNull();
    expect(backend.openInput).toHaveBeenLastCalledWith(expect.objectContaining({ key: "agent:one" }), { focus: true });
    act(() => openTask("two"));
    expect(backend.openInput).toHaveBeenLastCalledWith(expect.objectContaining({ key: "agent:two" }), { focus: true });
  });

  it("opens new tasks in the selected location and moves an unfinished draft with the layout", () => {
    act(() => setSessionLocation("toolWindow"));
    backend.openInput.mockClear();
    act(() => openHome("Keep this draft"));
    expect(useAgents.getState().homeOpen).toBe(true);
    expect(useAgents.getState().docked).toBeNull();
    expect(backend.openInput).not.toHaveBeenCalled();
    act(() => setSessionLocation("editor"));
    expect(useAgents.getState().homeOpen).toBe(false);
    expect(backend.openInput).toHaveBeenCalledWith(expect.objectContaining({ kind: "agent-home" }), { focus: true });
    expect(useAgents.getState().composers.get("home")?.text).toBe("Keep this draft");
  });

  it("drops the dock when the project changes", async () => {
    act(() => dockTask("one"));
    disconnect();
    expect(useAgents.getState().docked).toBeNull();
    expect(useAgents.getState().sessionLocation).toBe("toolWindow");
  });
});

describe("streaming entries", () => {
  it("grows the conversation in place, by revision, instead of copying it", () => {
    const user: AgentEntry = { type: "user", text: "Hi", attachments: [] };
    const entries: AgentEntry[] = [user, { type: "agent", text: "He" }];
    useAgents.setState({ entries: new Map([["one", entries]]) });
    const before = useAgents.getState();
    const beforeList = before.entries.get("one")!;

    emit({ type: "append", task: "one", subagent: null, index: 1, from: 2, text: "llo" });

    const after = useAgents.getState();
    expect(after.entries).toBe(before.entries);
    expect(after.entries.get("one")).toBe(beforeList);
    expect(beforeList[1]).toEqual({ type: "agent", text: "Hello" });
    expect(after.entryRevisions.get("one")).toBe(1);

    // A new entry is a structural change: the copy is replaced so array subscribers see it.
    emit({ type: "entry", task: "one", subagent: null, index: 2, entry: { type: "agent", text: "More" } });
    expect(useAgents.getState().entries).not.toBe(after.entries);
    expect(useAgents.getState().entries.get("one")).toHaveLength(3);
  });
});

describe("streaming while the conversation loads", () => {
  it("applies what arrived meanwhile on top of the loaded copy", async () => {
    let resolve!: (entries: AgentEntry[]) => void;
    backend.entries = new Promise((r) => (resolve = r));
    const load = loadEntries("one");
    // Sent before the copy was read, then after.
    emit({ type: "entry", task: "one", subagent: null, index: 1, entry: { type: "agent", text: "He" } });
    emit({ type: "append", task: "one", subagent: null, index: 1, from: 2, text: "llo" });
    emit({ type: "append", task: "one", subagent: null, index: 1, from: 5, text: " there" });
    const user: AgentEntry = { type: "user", text: "Hi", attachments: [] };
    await act(async () => {
      resolve([user, { type: "agent", text: "Hello" }]);
      await load;
    });
    expect(useAgents.getState().entries.get("one")).toEqual([user, { type: "agent", text: "Hello there" }]);
    emit({ type: "append", task: "one", subagent: null, index: 1, from: 11, text: "!" });
    expect(useAgents.getState().entries.get("one")?.[1]).toEqual({ type: "agent", text: "Hello there!" });
    expect(useAgents.getState().entryLoads.size).toBe(0);
  });
});

describe("the diff of an agent change", () => {
  const change = (path: string) => ({
    path,
    relPath: path.slice("/project/".length),
    kind: "modified" as const,
    added: 1,
    removed: 1,
    oldPath: null,
    repo: null,
  });

  it("shares the base read between a navigation probe and the editor", async () => {
    const read = vi.spyOn(commands, "agentBaseText");
    try {
      await openChangeDiff(task("one"), "/project/a.ts");
      const { path, left } = backend.openInput.mock.lastCall![0].data;
      const texts = await Promise.all([loadSide(path, left), loadSide(path, left)]);
      expect(texts).toEqual(["base of /project/a.ts", "base of /project/a.ts"]);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      read.mockRestore();
    }
  });

  it("opens an added file without reading sibling bases", async () => {
    const read = vi.spyOn(commands, "agentBaseText");
    try {
      const files = Array.from({ length: 7 }, (_, i) => change(`/project/${i}.ts`));
      useAgents.setState({ changes: new Map([["one", [...files, { ...change("/project/new.ts"), kind: "added" }]]]) });
      await openChangeDiff(task("one"), "/project/new.ts");
      expect(read).not.toHaveBeenCalled();
      expect(backend.openInput.mock.lastCall![0].data.left.absent).toBe(true);
    } finally {
      read.mockRestore();
    }
  });

  it("lists the task's other changed files, so F7 moves on to the next one", async () => {
    useAgents.setState({ changes: new Map([["one", [change("/project/a.ts"), change("/project/b.ts")]]]) });
    await openChangeDiff(task("one"), "/project/b.ts");
    const input = backend.openInput.mock.lastCall![0];
    expect(input.data.path).toBe("/project/b.ts");
    expect(await loadSide(input.data.path, input.data.left)).toBe("base of /project/b.ts");
    expect(input.data.chain.map((d: { path: string }) => d.path)).toEqual(["/project/a.ts", "/project/b.ts"]);
    const previous = chainNeighbour(input.data, -1)!;
    expect(await loadSide(previous.path, previous.left)).toBe("base of /project/a.ts");
  });

  it("in the last turn, lists that turn's files against how they were as it started", async () => {
    useAgents.setState({
      changes: new Map([["one", [change("/project/a.ts"), change("/project/b.ts")]]]),
      turnChanges: new Map([["one", [change("/project/b.ts")]]]),
    });
    await openChangeDiff(task("one"), "/project/b.ts", "turn");
    const input = backend.openInput.mock.lastCall![0];
    expect(input.data.left).toEqual({
      type: "text",
      text: "before the last turn: /project/b.ts",
      label: "Before Last Turn",
    });
    expect(input.data.chain).toBeUndefined();
  });

  it.each(["task", "turn"] as const)("says why the start of a file can't be shown (%s)", async (scope) => {
    const message = "large.txt had changes of yours when the task started that weren't saved";
    const read = vi.spyOn(commands, "agentBaseText").mockResolvedValue({
      status: "error",
      error: { kind: "invalidInput", message },
    });
    try {
      await openChangeDiff(task("one"), "/project/large.txt", scope);
      const { path, left } = backend.openInput.mock.lastCall![0].data;
      await expect(loadSide(path, left)).rejects.toThrow(`Cannot show how this file was at the start: ${message}`);
    } finally {
      read.mockRestore();
    }
  });

  it("opens a file outside the change list on its own", async () => {
    useAgents.setState({ changes: new Map([["one", [change("/project/a.ts")]]]) });
    await openChangeDiff(task("one"), "/project/c.ts");
    expect(backend.openInput.mock.lastCall![0].data.chain).toBeUndefined();
  });
});

describe("Send to Agent menus", () => {
  it("sends the selection from the editor and the files from an editor tab or the Project view", () => {
    const dispose = activate();
    try {
      const send = (menu: "editor" | "editorTab" | "projectView", dirs?: boolean[]) =>
        menuGroupItems(menu, { paths: ["/p/a.ts", "/p/src"].slice(0, dirs ? 2 : 1), dirs }).find(
          (i) => "action" in i && i.action === "agents.sendToAgent",
        );
      expect(send("editor")).toMatchObject({ arg: undefined });
      expect(send("editorTab")).toMatchObject({ arg: ["/p/a.ts"] });
      expect(send("projectView", [false, true])).toMatchObject({ arg: ["/p/a.ts", "/p/src/"] });
      // The editor and the Project view show it near the top, not among the other groups.
      const actions = (part: "top" | "rest") =>
        menuGroupItems("editor", { paths: ["/p/a.ts"] }, part).flatMap((i) => ("action" in i ? [i.action] : []));
      expect(actions("top")).toEqual(["agents.sendToAgent"]);
      expect(actions("rest")).not.toContain("agents.sendToAgent");
    } finally {
      dispose();
    }
  });
});

describe("Agent session notices", () => {
  it("translates the rollback warning and keeps saved paths verbatim", async () => {
    await connect();
    await setLocale("zh");
    try {
      emit({
        type: "notice",
        task: "one",
        severity: "warning",
        title: "Files saved in the IDE were kept during rollback",
        description: "Open\npricing.txt",
      });
      expect(backend.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "回滚时已保留在 IDE 中保存的文件",
          body: "Open\npricing.txt",
          verbatim: true,
        }),
      );
    } finally {
      await setLocale("en");
    }
  });

  it("warns when the review queue left changes out, and only then", async () => {
    await connect();
    backend.notify.mockClear();
    emit({ type: "review", files: [] });
    expect(backend.notify).not.toHaveBeenCalled();
    emit({ type: "review", files: [], leftOut: true });
    expect(backend.notify).toHaveBeenCalledOnce();
    expect(backend.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warning", title: "Some agent changes aren't marked for review" }),
    );
  });

  it("surfaces live notice events as verbatim notifications without altering entries", async () => {
    backend.tasks = [task("one", "running")];
    await connect();
    backend.notify.mockClear();

    emit({
      type: "notice",
      task: "one",
      severity: "warning",
      title: "Rate limit near",
      description: "80% used",
    });
    expect(backend.notify).toHaveBeenCalledWith({
      level: "warning",
      title: "Rate limit near",
      body: "80% used",
      group: "tools",
      verbatim: true,
    });

    emit({
      type: "notice",
      task: "one",
      severity: "unknown",
      title: "Heads up",
      description: null,
    });
    expect(backend.notify).toHaveBeenLastCalledWith({
      level: "info",
      title: "Heads up",
      body: undefined,
      group: "tools",
      verbatim: true,
    });
    expect(useAgents.getState().entries.get("one")).toBeUndefined();
  });
});

import { conversationOf } from "@/test/conversation";
import { gzipSync } from "node:zlib";
import { Lexer } from "marked";
import * as phoneRoute from "@/phone/route";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { executeAction, registerActions } from "@/platform/actions";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { setContext } from "@/platform/context";
import { deferred } from "@/test/deferred";
import { EditorShownProvider } from "@/workbench/contributions";
import { useFormFactor } from "@/platform/formFactor";
import { hideContextMenu, useContextMenuStore } from "@/ui";
import type { AgentProvider, AgentChange, AgentCommit, AgentEntry, AgentTask, RemoteSession } from "@/bindings";
import { AgentsView } from "./AgentsView";
import { SessionEditor } from "./SessionEditor";
import {
  EMPTY_AUTOMATION_SNAPSHOT,
  closeAutomationDialog,
  defaultAutomationsBackend,
  useAutomations,
} from "./automationsModel";
import { originalImages } from "./mobileImages";
import { conversationRows } from "./session/conversationRows";
import { ThoughtEntry } from "./session/toolEntries";
import {
  CHANGES_KIND,
  changesKey,
  entriesKey,
  SESSION_KIND,
  sessionKey,
  subagentKey,
  type SubagentEntry,
} from "./model";
import { ChangesTab } from "./session/ChangesTab";
import * as ChangesTabMod from "./session/ChangesTab";
import {
  acceptChanges,
  loadEarlierEntries,
  readEntries,
  readEntriesPage,
  disconnect,
  updateComposer,
  cancelQueuedEdit,
  replySettings,
  forkExternalSession,
  hideImportSessions,
  importExternalSessions,
  ownSessions,
  refreshChanges,
  refreshExternalSessions,
  releaseClosedTaskCache,
  rollbackChanges,
  scheduleChanges,
  showImportSessions,
  useAgents,
} from "./store";
import { usePairedHost } from "@/platform/hostCommands";
import { ImportSessionsOverlay } from "./ImportSessionsDialog";
import { useSessionListOptions } from "./sessionListOptions";
import { useChangesOptions } from "./changesOptions";
import { taskActions, taskMenu } from "./taskActions";
import { replyActions } from "./replyActions";
import { focusedSession } from "./sessionFocus";
import styles from "./Session.module.css";
import chipStyles from "./ReferenceChip.module.css";
import { caretOf, textOf, typeIn } from "./composerTesting";

const backend = vi.hoisted(() => ({
  entries: new Map<string, AgentEntry[]>(),
  changes: [] as AgentChange[],
  changesCalls: 0,
  turnChanges: [] as AgentChange[],
  grouped: { uncommitted: [] as AgentChange[], commits: [] as AgentCommit[] },
  groupedCalls: 0,
  rolledBack: [] as Array<[string, string[] | null, string | null]>,
  answers: [] as Array<[string, number, string | null]>,
  questionAnswers: [] as Array<[string, string, string | null]>,
  questionError: null as string | null,
  fetched: [] as string[],
  entryError: null as string | null,
  entryWait: null as Promise<void> | null,
  external: [] as Array<{
    provider: string;
    sessionId: string;
    title: string;
    cwd: string | null;
    updatedMs: number;
    createdMs?: number | null;
    inUse?: boolean;
    parentSessionId?: string | null;
  }>,
  imported: [] as Array<[string, string]>,
  forked: [] as Array<[string, string, string]>,
  retryPrompt: vi.fn(),
  forkTask: vi.fn(),
  importError: null as string | null,
  importErrors: new Map<string, string>(),
  importWait: null as Promise<void> | null,
  errors: [] as Array<[string, string]>,
  errorWait: null as Promise<void> | null,
  externalCalls: 0,
  externalScopes: [] as string[],
  externalWait: null as Promise<void> | null,
  externalError: null as string | null,
  accepted: [] as Array<[string, string[] | null]>,
  acceptedOutcome: { accepted: ["very-long-file-name.ts"], skipped: [] } as {
    accepted: string[];
    skipped: Array<{ path: string; reason: string }>;
  },
  confirmed: [] as string[],
  confirmAnswer: true,
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: {
    agentEntriesMobile: vi.fn(),
    agentRefreshSession: vi.fn(async () => ({ status: "ok", data: null })),
    agentEntryImage: vi.fn(),
    agentPrompt: backend.retryPrompt,
    agentFork: backend.forkTask,
    fsProbe: async () => ({
      status: "ok",
      data: { size: 1, binary: false, tooLarge: false },
    }),
    agentRefreshUsageLimits: vi.fn(async () => ({ status: "ok", data: null })),
    agentAccount: vi.fn(async (): Promise<{ status: "ok"; data: string | null }> => ({ status: "ok", data: null })),
    agentContextUsage: vi.fn(async () => ({
      status: "ok",
      data: {
        model: "Claude",
        totalTokens: 3200,
        maxTokens: 200000,
        isAutoCompactEnabled: true,
        autoCompactThreshold: 180000,
        categories: [
          { name: "System tools", tokens: 3200, kind: "used" },
          { name: "Free space", tokens: 196800, kind: "free" },
        ],
      },
    })),
    get agentConversation() {
      return conversationOf(this.agentEntries);
    },
    agentEntries: async (id: string, sub: string | null) => {
      const key = sub ? `${id}/${sub}` : id;
      backend.fetched.push(key);
      await backend.entryWait;
      if (backend.entryError !== null)
        return {
          status: "error",
          error: { kind: "unavailable", message: backend.entryError },
        };
      return { status: "ok", data: backend.entries.get(key) ?? [] };
    },
    agentChanges: async (_task: string, view: string | null) => {
      if (view === "lastTurn") return { status: "ok", data: backend.turnChanges };
      backend.changesCalls += 1;
      return { status: "ok", data: backend.changes };
    },
    agentBaseText: async () => ({ status: "ok", data: "" }),
    vcsOpenExternalLog: async () => ({ status: "ok", data: null }),
    agentGroupedChanges: async () => {
      backend.groupedCalls += 1;
      return { status: "ok", data: backend.grouped };
    },
    agentRollbackChanges: async (task: string, paths: string[] | null, view: string | null) => {
      backend.rolledBack.push([task, paths, view]);
      return { status: "ok", data: null };
    },
    agentAcceptChanges: async (task: string, paths: string[] | null) => {
      backend.accepted.push([task, paths]);
      return { status: "ok", data: backend.acceptedOutcome };
    },
    vcsBranchInfo: async () => ({ status: "ok", data: { head: "main" } }),
    agentRespond: async (task: string, permission: number, option: string | null) => {
      backend.answers.push([task, permission, option]);
      return { status: "ok", data: null };
    },
    agentAnswerQuestion: async (task: string, question: string, answer: string | null) => {
      backend.questionAnswers.push([task, question, answer]);
      if (backend.questionError) throw new Error(backend.questionError);
      return { status: "ok", data: null };
    },
    agentExternalSessions: async (scope: string) => {
      backend.externalCalls += 1;
      backend.externalScopes.push(scope);
      await backend.externalWait;
      if (backend.externalError !== null) throw new Error(backend.externalError);
      return { status: "ok", data: backend.external };
    },
    agentImportSession: async (provider: string, sessionId: string) => {
      backend.imported.push([provider, sessionId]);
      await backend.importWait;
      if (backend.importError !== null) throw new Error(backend.importError);
      const failure = backend.importErrors.get(sessionId);
      if (failure) throw new Error(failure);
      const found = backend.external.find((e) => e.provider === provider && e.sessionId === sessionId);
      if (!found) throw new Error("unknown session");
      return {
        status: "ok",
        data: {
          ...task(`imported-${sessionId}`),
          id: `imported-${sessionId}`,
          title: found.title,
          imported: true,
          provider,
        },
      };
    },
    agentForkSession: async (provider: string, sessionId: string, cwd: string) => {
      backend.forked.push([provider, sessionId, cwd]);
      const found = backend.external.find((e) => e.provider === provider && e.sessionId === sessionId);
      if (!found) throw new Error("unknown session");
      return {
        status: "ok",
        data: {
          ...task(`forked-${sessionId}`),
          id: `forked-${sessionId}`,
          title: found.title,
          provider,
        },
      };
    },
  },
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: () => Promise.resolve(() => {}),
  }),
}));
vi.mock("@/workbench/messages", async (original) => ({
  ...(await original<typeof import("@/workbench/messages")>()),
  confirm: async (options: { title: string }) => {
    backend.confirmed.push(options.title);
    return backend.confirmAnswer;
  },
  showError: async (title: string, message: unknown) => {
    backend.errors.push([title, String(message)]);
    await backend.errorWait;
  },
}));
const editors = vi.hoisted(() => ({ closeInput: vi.fn(), openInput: vi.fn() }));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => editors,
  toolWindowService: () => ({ show: vi.fn() }),
}));

const task = (id: string): AgentTask => ({
  id,
  title: id,
  provider: "codex",
  status: "ready",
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
const subagent: SubagentEntry = {
  type: "subagent",
  id: "child",
  title: "Explore task A",
  description: null,
  status: "done",
  error: null,
  prompt: null,
  reply: null,
  tools: 0,
  activity: null,
  startedMs: 0,
  endedMs: 1,
  cancellable: false,
};
const input = (id: string) => ({
  kind: SESSION_KIND,
  key: sessionKey(id),
  data: { task: id },
});
const childInput = (id: string, sub: string) => ({
  kind: SESSION_KIND,
  key: subagentKey(id, sub),
  data: { task: id, subagent: sub },
});
const renderChanges = (id: string) =>
  render(<ChangesTab input={{ kind: CHANGES_KIND, key: changesKey(id), data: { task: id } }} />);
/** The Changes tab's file tree (the diff beside it names the files too). */
const changedFiles = () => screen.findByRole("tree", { name: "Changed files" });
const stream = () => document.querySelector<HTMLDivElement>(`.${styles.stream}`)!;

const claudeProvider: AgentProvider = {
  id: "claude",
  name: "Claude Code",
  command: "claude",
  program: "claude",
  args: [],
  defaultProgram: null,
  defaultArgs: [],
  loginHint: null,
  commandOverridden: false,
  commandEditable: true,
  commandReadOnlyReason: null,
  installed: true,
  canSignIn: false,
  canCheckCliUpdate: false,
  canDuplicate: false,
  env: {},
  commands: [],
  source: { kind: "builtin" },
  config: [],
  thoughtLevels: {},
};

const tool = (id: string, overrides: Partial<Extract<AgentEntry, { type: "tool" }>> = {}): AgentEntry => ({
  type: "tool",
  id,
  title: id,
  kind: "read",
  status: "completed",
  locations: [],
  output: null,
  diffs: [],
  ...overrides,
});

let disposeActions: () => void;
const scrollTopDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTop");
afterEach(() => {
  disposeActions();
  hideContextMenu();
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (scrollTopDescriptor) Object.defineProperty(HTMLElement.prototype, "scrollTop", scrollTopDescriptor);
  else Reflect.deleteProperty(HTMLElement.prototype, "scrollTop");
});

beforeEach(() => {
  disposeActions = registerActions([...replyActions, ...taskActions]);
  useProject.setState({ settings: null });
  backend.entryError = null;
  backend.entryWait = null;
  disconnect();
  localStorage.clear();
  backend.changes = [];
  backend.changesCalls = 0;
  backend.turnChanges = [];
  backend.grouped = { uncommitted: [], commits: [] };
  backend.groupedCalls = 0;
  backend.rolledBack = [];
  backend.external = [];
  // The flat list unless a test asks for the grouped view, so counts and selections stay as before.
  useChangesOptions.setState({ groupByCommit: false, scope: "task" });
  backend.imported = [];
  backend.forked = [];
  backend.retryPrompt.mockReset().mockResolvedValue({ status: "ok", data: null });
  backend.forkTask.mockReset().mockResolvedValue({ status: "ok", data: task("forked") });
  backend.importError = null;
  backend.importErrors = new Map();
  backend.importWait = null;
  backend.errors = [];
  backend.errorWait = null;
  backend.externalCalls = 0;
  backend.externalScopes = [];
  backend.externalWait = null;
  backend.externalError = null;
  backend.accepted = [];
  backend.acceptedOutcome = {
    accepted: ["very-long-file-name.ts"],
    skipped: [],
  };
  backend.confirmed = [];
  backend.confirmAnswer = true;
  backend.entries = new Map([
    ["A", [{ type: "agent", text: "Answer A" }, subagent]],
    [entriesKey("A", "child"), [{ type: "agent", text: "Child answer" }]],
    ["B", [{ type: "agent", text: "Answer B" }]],
  ]);
  useAgents.setState({
    loaded: true,
    sessionLocation: "editor",
    homeOpen: false,
    tasks: new Map([task("A"), task("B")].map((t) => [t.id, t])),
    entries: new Map(backend.entries),
    external: [],
    externalScope: "project",
    externalError: null,
  });
  useSessionListOptions.setState({ scope: "project", sort: "newest" });
});

it("shows a Codex auto approval as a completed permission and keeps other warnings as alerts", async () => {
  const approved = "Automatic approval review approved (risk: low, authorization: high): Local tests only.";
  const warnings = [
    "Automatic approval review is unavailable",
    "Automatic approval review denied (risk: high, authorization: low): Outside the project.",
    "Automatic approval review approved by mistake",
    `Command failed: ${approved}`,
  ];
  backend.entries.set(
    "A",
    [approved, ...warnings].map((message) => ({ type: "error", message })),
  );
  useAgents.setState({ entries: new Map(backend.entries) });
  render(<SessionEditor input={input("A")} />);
  expect((await screen.findByText(approved)).closest('[role="status"]')).toHaveClass(styles.permissionDone!);
  expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toEqual(warnings);
});

it("uses the original agent for auto approvals after a handoff", async () => {
  const previous = "Automatic approval review approved (risk: medium, authorization: high): Run the build.";
  const current = "Automatic approval review approved (risk: low, authorization: high): Read the output.";
  const switched = { ...task("A"), provider: "other", previousAgents: [{ provider: "local", endEntry: 1 }] };
  backend.entries.set(
    "A",
    [previous, current].map((message) => ({ type: "error", message })),
  );
  useAgents.setState({
    providers: [{ id: "local", base: "codex", name: "Local" } as AgentProvider],
    tasks: new Map([["A", switched]]),
    entries: new Map(backend.entries),
  });
  render(<SessionEditor input={input("A")} />);
  expect((await screen.findByText(previous)).closest('[role="status"]')).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent(current);
});

it("shows an agent's warning as a notice, not an error", async () => {
  const warning = "clamping SessionEnd hook timeout to 3s in hooks.json";
  backend.entries.set("A", [
    { type: "user", text: "hello", attachments: [], images: [], steered: false, sentMs: null, doneMs: null },
    { type: "error", message: warning, warning: true },
    { type: "agent", text: "Hi" },
  ]);
  useAgents.setState({ tasks: new Map([["A", task("A")]]), entries: new Map(backend.entries) });
  render(<SessionEditor input={input("A")} />);
  expect((await screen.findByText(warning)).closest('[role="status"]')).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("offers recovery for a Codex writer conflict and keeps the failed message in a fork", async () => {
  const message = "thread s1 already has an active writer";
  const failed: AgentTask = { ...task("A"), status: "failed", error: message };
  const entries: AgentEntry[] = [
    { type: "user", text: "Please continue", attachments: [], images: [], steered: false, sentMs: null, doneMs: null },
    { type: "error", message },
  ];
  backend.entries.set("A", entries);
  useAgents.setState({ tasks: new Map([["A", failed]]), entries: new Map(backend.entries) });
  render(<SessionEditor input={input("A")} />);
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await waitFor(() =>
    expect(backend.retryPrompt).toHaveBeenCalledWith("A", expect.objectContaining({ text: "Please continue" }), false),
  );
  fireEvent.click(screen.getByRole("button", { name: "Fork" }));
  await waitFor(() => expect(backend.forkTask).toHaveBeenCalledWith("A", null));
  await waitFor(() => expect(useAgents.getState().composers.get("forked")?.text).toBe("Please continue"));
});

it("queues the next message for the chosen agent and preserves earlier reply authors", async () => {
  setContext("projectOpen", true);
  try {
    const active = { ...task("A"), status: "running" as const, previousAgents: [{ provider: "claude", endEntry: 1 }] };
    const providers = ["claude", "codex"].map((id) => ({ id, name: id, installed: true }) as AgentProvider);
    backend.entries.set("A", [{ type: "agent", text: "First agent's answer" }]);
    useAgents.setState({ providers, tasks: new Map([["A", active]]), entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    expect((await screen.findByText("First agent's answer")).closest("[data-author]")).toHaveTextContent("claude");
    fireEvent.click(screen.getByRole("button", { name: "Choose Agent for Next Message" }));
    fireEvent.click(screen.getByRole("option", { name: "claude" }));
    const editor = screen.getByRole("textbox", { name: /message/i });
    await act(async () => typeIn(editor, "Continue the fix"));
    fireEvent.click(screen.getByRole("button", { name: "Queue" }));
    await waitFor(() =>
      expect(backend.retryPrompt).toHaveBeenCalledWith(
        "A",
        expect.objectContaining({
          text: "Continue the fix",
          targetProvider: "claude",
        }),
        false,
      ),
    );
  } finally {
    setContext("projectOpen", false);
  }
});

it("restores the preserved draft when /automate takes a queued edit", async () => {
  const active = { ...task("A"), status: "running" as const };
  const original = { id: "queued", prompt: { text: "Check the notes", files: [], images: [] } };
  const stashed = { text: "Update the checklist", files: [], images: [] };
  useAgents.setState({ tasks: new Map([["A", active]]), queuedEdits: new Map([["A", { original, stashed }]]) });
  updateComposer("A", { text: "/automate Check the notes" });
  onTestFinished(closeAutomationDialog);
  render(<SessionEditor input={input("A")} />);
  fireEvent.click(await screen.findByRole("button", { name: "Queue" }));
  expect(useAutomations.getState().draftPrompt).toBe("Check the notes");
  expect(useAgents.getState().composers.get("A")?.text).toBe(stashed.text);
  expect(useAgents.getState().queuedEdits.has("A")).toBe(false);
});

it.each(["Send in 15 minutes", "Loop every 10 minutes (/loop 10m)", "Save as Persistent Automation…"])(
  "restores the preserved draft when Add menu %s takes a queued edit",
  async (label) => {
    const active = { ...task("A"), status: "running" as const };
    const original = { id: "queued", prompt: { text: "Check the notes", files: [], images: [] } };
    const stashed = { text: "Update the checklist", files: [], images: [] };
    useAgents.setState({ tasks: new Map([["A", active]]), queuedEdits: new Map([["A", { original, stashed }]]) });
    updateComposer("A", { text: "Check the notes" });
    onTestFinished(async () => {
      closeAutomationDialog();
      const schedules = useAutomations.getState().snapshot.sessionSchedules;
      await Promise.all(schedules.map((sc) => defaultAutomationsBackend.deleteSessionSchedule(sc.id)));
      useAutomations.setState({ snapshot: EMPTY_AUTOMATION_SNAPSHOT, loaded: false, error: null });
    });
    render(<SessionEditor input={input("A")} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add Context" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Schedule or Loop Message" }));
    fireEvent.click(screen.getByRole("menuitem", { name: label }));
    await waitFor(() => expect(useAgents.getState().composers.get("A")?.text).toBe(stashed.text));
    expect(useAgents.getState().queuedEdits.has("A")).toBe(false);
    expect(screen.queryByText("Editing queued message")).toBeNull();
    if (label === "Save as Persistent Automation…") {
      expect(useAutomations.getState().draftPrompt).toBe("Check the notes");
    } else {
      await waitFor(() => expect(useAutomations.getState().snapshot.sessionSchedules).toHaveLength(1));
    }
  },
);

it.each(["Send in 15 minutes", "Loop every 10 minutes (/loop 10m)"])(
  "keeps newer composer text typed while Add menu %s is saving",
  async (label) => {
    const pending = deferred<Awaited<ReturnType<typeof defaultAutomationsBackend.createSessionSchedule>>>();
    const create = vi.spyOn(defaultAutomationsBackend, "createSessionSchedule").mockReturnValueOnce(pending.promise);
    const snapshot = vi.spyOn(defaultAutomationsBackend, "snapshot").mockResolvedValue(EMPTY_AUTOMATION_SNAPSHOT);
    updateComposer("A", { text: "Check the notes" });
    render(<SessionEditor input={input("A")} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add Context" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Schedule or Loop Message" }));
    fireEvent.click(screen.getByRole("menuitem", { name: label }));
    expect(create).toHaveBeenCalledTimes(1);
    updateComposer("A", { text: "Follow-up typed while saving" });
    snapshot.mockClear();
    pending.resolve({} as Awaited<ReturnType<typeof defaultAutomationsBackend.createSessionSchedule>>);
    await waitFor(() => expect(snapshot).toHaveBeenCalledTimes(1));
    expect(useAgents.getState().composers.get("A")?.text).toBe("Follow-up typed while saving");
  },
);

it("restores the recipient when cancelling an edit of a queued handoff", async () => {
  const active = task("A");
  const original = { id: "queued", prompt: { text: "For Claude", files: [], images: [], targetProvider: "claude" } };
  const stashed = { text: "For Codex", files: [], images: [] };
  useAgents.setState({ queuedEdits: new Map([["A", { original, stashed }]]) });
  updateComposer("A", {
    text: original.prompt.text,
    targetProvider: "claude",
    targetConfig: [{ id: "effort", value: "high" }],
  });
  await cancelQueuedEdit("A");
  const restored = useAgents.getState().composers.get("A")!;
  expect(restored.text).toBe(stashed.text);
  expect(replySettings(active, restored)).toMatchObject({ recipient: "codex", handoff: false, choices: [] });
});

it("opens a subagent from the list beside the context meter", async () => {
  const active = {
    ...task("A"),
    subagents: [
      {
        id: "child",
        parent: null,
        title: "Explore task A",
        description: null,
        status: "done" as const,
        error: null,
        activity: null,
        model: null,
        startedMs: 0,
        endedMs: 1,
        cancellable: false,
      },
    ],
  };
  useAgents.setState({ tasks: new Map([["A", active]]) });
  editors.openInput.mockClear();
  render(<SessionEditor input={input("A")} />);
  fireEvent.click(screen.getByRole("button", { name: "Subagents" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /Explore task A/ }));
  expect(editors.openInput).toHaveBeenCalledWith(
    expect.objectContaining({
      key: subagentKey("A", "child"),
      data: expect.objectContaining({ task: "A", subagent: "child" }),
    }),
    expect.objectContaining({ focus: true }),
  );
});

it("shows the original provider on an archived subagent's reply", async () => {
  const active = { ...task("A"), previousAgents: [{ provider: "claude", endEntry: 2 }] };
  useAgents.setState({ tasks: new Map([["A", active]]), providers: [] });
  render(<SessionEditor input={childInput("A", "child")} />);
  expect((await screen.findByText("Child answer")).closest("[data-author]")).toHaveTextContent("claude");
});

it("opens a subagent's card as its own tab, not in the task's tab", async () => {
  editors.openInput.mockClear();
  render(<SessionEditor input={input("A")} />);
  fireEvent.click(await screen.findByRole("button", { name: /Explore task A/ }));
  expect(editors.openInput).toHaveBeenCalledWith(
    expect.objectContaining({
      key: subagentKey("A", "child"),
      data: expect.objectContaining({ task: "A", subagent: "child" }),
    }),
    expect.objectContaining({ focus: true }),
  );
});

it("closes a subagent's own page and opens its task from the back button", async () => {
  editors.openInput.mockClear();
  render(<SessionEditor input={childInput("A", "child")} />);
  await screen.findByText("Child answer");
  fireEvent.click(screen.getByRole("button", { name: "Back to Task" }));
  await waitFor(() =>
    expect(editors.openInput).toHaveBeenCalledWith(
      expect.objectContaining({ key: sessionKey("A"), data: expect.objectContaining({ task: "A" }) }),
      expect.anything(),
    ),
  );
});

describe("conversation rows", () => {
  it("keeps authors above messages and their folded work with matching icon-only actions", async () => {
    const user = (text: string): AgentEntry => ({
      type: "user",
      text,
      attachments: [],
      steered: false,
      sentMs: null,
      doneMs: null,
    });
    backend.entries.set("A", [
      user("First question"),
      { type: "agent", text: "First reply" },
      tool("read"),
      { type: "agent", text: "More detail" },
      user("Next question"),
      { type: "thought", text: "Considering the next question" },
      tool("next"),
      { type: "agent", text: "Next reply" },
    ]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("More detail");
    expect(stream().querySelectorAll(`.${styles.agentAuthor} .${styles.role}`)).toHaveLength(2);
    const author = stream().querySelectorAll(`.${styles.agentAuthor}`)[1]!;
    expect(author.nextElementSibling).toHaveClass(styles.processRun!);
    expect(author.parentElement?.nextElementSibling?.firstElementChild).toHaveClass(styles.agentMessage!);
    const quote = within(stream()).getAllByRole("button", {
      name: "Quote Reply",
    });
    const copy = within(stream()).getAllByRole("button", {
      name: "Copy Markdown",
    });
    // One per turn: only a turn's final reply carries actions.
    expect(quote).toHaveLength(2);
    for (const button of [...quote, ...copy]) {
      expect(button.textContent).toBe("");
      expect(button.querySelector("svg path")).not.toBeNull();
      expect(button.parentElement).toHaveClass(styles.messageActions!);
    }
    expect(stream()).not.toHaveTextContent("66");
    expect(quote[0]?.className).toBe(copy[0]?.className);
    expect(within(stream()).getAllByRole("button", { name: "Copy" })[0]?.className).toBe(copy[0]?.className);
  });

  it.each([null, "allow"])("keeps tool, reasoning, plan and approval rows in one author run (%s)", async (chosen) => {
    backend.entries.set("A", [
      { type: "agent", text: "I’ll read package.json…" },
      tool("one"),
      tool("two"),
      { type: "agent", text: "More detail" },
      tool("List .", { status: "running" }),
      {
        type: "permission",
        id: 1,
        title: "Run python3",
        command: "python3",
        options: [],
        chosen,
      },
      {
        type: "plan",
        items: [{ content: "Check files", status: "in_progress" }],
      },
      { type: "thought", text: "Consider the result" },
      { type: "agent", text: "Done" },
    ]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Done");
    expect(stream().querySelectorAll(`.${styles.agentAuthor}`)).toHaveLength(1);
    expect(stream().firstElementChild?.firstElementChild).toHaveClass(styles.agentAuthor!);
  });

  it.each<AgentEntry>([subagent, { type: "message", incoming: true, text: "Parent request" }])(
    "starts another author run after $type entries",
    async (other) => {
      backend.entries.set("A", [
        { type: "agent", text: "Before the switch" },
        other,
        { type: "thought", text: "After the switch" },
        tool("read"),
        { type: "agent", text: "After the work" },
      ]);
      useAgents.setState({ entries: new Map(backend.entries) });
      render(<SessionEditor input={input("A")} />);
      await screen.findByText("After the work");
      const authors = stream().querySelectorAll(`.${styles.agentAuthor}`);
      expect(authors).toHaveLength(2);
      expect(stream().children[1]?.querySelector(`.${styles.agentAuthor}`)).toBeNull();
      expect(authors[1]?.nextElementSibling).toHaveClass(styles.processRun!);
      expect(authors[1]?.parentElement?.nextElementSibling?.firstElementChild).toHaveClass(styles.agentMessage!);
    },
  );

  it("puts the time and hover actions under a turn's final reply only", async () => {
    backend.entries.set("A", [
      {
        type: "user",
        text: "Question",
        attachments: [],
        steered: false,
        sentMs: 1000,
        doneMs: 13000,
      },
      { type: "agent", text: "First reply" },
      tool("read"),
      { type: "agent", text: "Final reply" },
    ]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Final reply");
    const [first, last] = stream().querySelectorAll(`.${styles.agentMessage}`);
    expect(first?.children).toHaveLength(1);
    const [card, footer] = last!.children;
    expect(card).toHaveClass(styles.agentCard!);
    expect(footer).toHaveClass(styles.messageFooter!);
    expect(footer?.firstElementChild).toHaveClass(styles.messageTime!);
    expect(footer?.firstElementChild).toHaveTextContent("12s");
    expect(footer?.lastElementChild).toHaveClass(styles.messageActions!);
    // Your message keeps its actions and time beside "You", above it.
    expect(stream().querySelector(`.${styles.userMessage} > .${styles.messageFooter}`)).toBeNull();
    expect(
      stream().querySelector(`.${styles.userMessage} > .${styles.messageHead} .${styles.messageActions}`),
    ).not.toBeNull();
  });

  it("ends a multi-click selection in the reply text before its footer", async () => {
    backend.entries.set("A", [
      { type: "user", text: "Question", attachments: [], steered: false, sentMs: 1, doneMs: 2 },
      { type: "agent", text: "Final reply" },
    ]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    const reply = await screen.findByText("Final reply");
    const text = reply.firstChild!;
    const footer = stream().querySelector(`.${styles.messageFooter}`)!;
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(text, 0, footer, 0);
    fireEvent.mouseUp(reply, { detail: 3 });
    expect(selection.focusNode).toBe(text);
    expect(selection.toString()).toBe("Final reply");
  });

  it("builds only the requested tail, with absolute indexes", () => {
    const entries = Array.from({ length: 45 }, (_, i) => ({ type: "agent", text: `reply ${i}` }) as AgentEntry);
    const rows = conversationRows(entries, 40);
    expect(rows).toHaveLength(5);
    expect(rows.map((row) => row.index)).toEqual([40, 41, 42, 43, 44]);
  });
});

describe("process folding", () => {
  const issueLine = "Fix update_user_status — should not touch my_config_table";
  it.each([
    [issueLine, issueLine],
    ["API_KEY v2_user_ID x__y 用户_状态", "API_KEY v2_user_ID x__y 用户_状态"],
    ["*italic* _italic_ **bold** __bold__", "italic italic bold bold"],
    ["\n  ## **Fix _user_id_** in `my_config_table`  \nMore", "Fix user_id in my_config_table"],
    ["- Check (_user_id_), then __API_KEY__.", "Check (user_id), then API_KEY."],
    ["* Keep `__init__` and a * b", "Keep __init__ and a * b"],
    ["# Read [the docs](api_v2) for _private", "Read [the docs](api_v2) for _private"],
    ["**[user_id](api_v2)** and `user_name`", "[user_id](api_v2) and user_name"],
    ["**" + "a".repeat(252) + "**", "a".repeat(252)],
    ["", "Reasoning"],
    ["  \n ", "Reasoning"],
    ["# ***", "Reasoning"],
  ])("previews the first non-empty line of %j", (text, expected) => {
    const { container } = render(
      <ThoughtEntry task={task("A")} text={text} took={null} working={false} onDiagramDrawn={vi.fn()} />,
    );
    expect(container.querySelector("summary")?.textContent).toBe(expected);
  });

  it("keeps long thought previews intact without lexing unbounded delimiter runs", () => {
    const lex = vi.spyOn(Lexer, "lexInline");
    const props = { task: task("A"), took: null, working: false, onDiagramDrawn: vi.fn() };
    const { container, rerender } = render(<ThoughtEntry {...props} text="" />);
    for (const line of [
      "_".repeat(20_000) + "a",
      "_*a".repeat(1666) + "x",
      "a".repeat(255) + "👩🏽‍💻 [user_id](api_v2)",
      "a".repeat(255) + "e\u0301",
    ]) {
      rerender(<ThoughtEntry {...props} text={`# ${line}\nMore`} />);
      expect(container.querySelector("summary")?.textContent).toBe(line);
    }
    expect(lex).not.toHaveBeenCalled();
  });

  it("folds reasoning and tool calls into one block", async () => {
    backend.entries.set("A", [
      { type: "thought", text: "**think one**\n\nCheck `update_user_status`." },
      tool("one"),
      { type: "thought", text: "think two" },
      tool("two"),
      { type: "agent", text: "Answer A" },
    ]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    const summary = await screen.findByText("Read 2 files");
    const fold = summary.closest("details")!;
    expect(fold.open).toBe(false);
    // Folded content is rendered once opened, a level at a time.
    const open = (details: HTMLDetailsElement) => {
      details.open = true;
      fireEvent(details, new Event("toggle"));
    };
    expect(screen.queryByText("think one")).toBeNull();
    open(fold);
    // A folded thought shows its first line; opening it shows the rest.
    const thought = (await screen.findByText("think one")).closest("details")!;
    expect(thought.open).toBe(false);
    open(thought);
    const body = thought.querySelector(`.${styles.thoughtBody}`)!;
    expect(body.querySelector("strong")).toHaveTextContent("think one");
    expect(body.querySelector("code")).toHaveTextContent("update_user_status");
  });
});

describe("tool result images", () => {
  it.each(["grouped", "each"] as const)("keeps tool images visible with %s tools", async (toolCalls) => {
    useProject.setState({ settings: { agents: { toolCalls } } as never });
    const image = { mimeType: "image/png", data: "aW1hZ2U=", name: null };
    backend.entries.set("A", [
      { type: "user", text: "Render a preview", attachments: [], steered: false, sentMs: 1000, doneMs: 2000 },
      { type: "thought", text: "Rendering" },
      tool("preview", { images: [image] }),
      tool("inspect", { output: "Preview ready" }),
      { type: "agent", text: "Here is the result." },
      { type: "user", text: "Thanks", attachments: [], steered: false, sentMs: 3000, doneMs: 4000 },
      { type: "agent", text: "You're welcome." },
    ]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Here is the result.");
    expect(!!stream().querySelector(`.${styles.processRun}`)).toBe(toolCalls === "grouped");
    const preview = screen.getByRole("img", { name: "Image" });
    expect(preview).toHaveAttribute("src", "data:image/png;base64,aW1hZ2U=");
    expect(preview.closest("details")).toBeNull();
    fireEvent.click(preview.closest("button")!);
    const dialog = await screen.findByRole("dialog", { name: "Image" });
    expect(within(dialog).getByRole("img")).toHaveAttribute("src", "data:image/png;base64,aW1hZ2U=");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getAllByRole("img", { name: "Image" })).toHaveLength(1);
  });
});

describe("turn layout", () => {
  it("keeps interim text visible while folding tool runs between messages", async () => {
    backend.entries.set("A", [
      {
        type: "user",
        text: "Question",
        attachments: [],
        steered: false,
        sentMs: 1000,
        doneMs: 13000,
      },
      { type: "thought", text: "think" },
      tool("one"),
      { type: "agent", text: "Interim note" },
      tool("two", { kind: "execute" }),
      tool("three", { kind: "execute" }),
      { type: "agent", text: "Final reply" },
    ]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    expect(await screen.findByText("Interim note")).toBeInTheDocument();
    expect(screen.getByText("Read 1 file")).toBeInTheDocument();
    expect(screen.getByText("Ran 2 commands")).toBeInTheDocument();
    expect(screen.getByText("Final reply")).toBeInTheDocument();
  });

  it("shows the working indicator after the latest output while a turn runs", async () => {
    backend.entries.set("A", [
      {
        type: "user",
        text: "Question",
        attachments: [],
        steered: false,
        sentMs: 1000,
        doneMs: null,
      },
      tool("one"),
      { type: "agent", text: "Interim note" },
    ]);
    useAgents.setState({
      entries: new Map(backend.entries),
      tasks: new Map(useAgents.getState().tasks).set("A", {
        ...useAgents.getState().tasks.get("A")!,
        status: "running",
      }),
    });
    render(<SessionEditor input={input("A")} />);
    expect(await screen.findByText("Interim note")).toBeInTheDocument();
    // The turn isn't over: its latest message is no final reply yet.
    expect(stream().querySelector(`.${styles.agentMessage} > .${styles.messageFooter}`)).toBeNull();
    // What the agent is doing ends the conversation, below its latest output.
    const working = stream().querySelector(`.${styles.working}`);
    expect(working).toHaveRole("status");
    expect(stream().lastElementChild).toBe(working);
  });
});

describe("working status", () => {
  const running = (entries: AgentEntry[]) => {
    backend.entries.set("A", [
      { type: "user", text: "Question", attachments: [], steered: false, sentMs: 1000, doneMs: null },
      ...entries,
    ]);
    useAgents.setState({
      entries: new Map(backend.entries),
      tasks: new Map(useAgents.getState().tasks).set("A", {
        ...useAgents.getState().tasks.get("A")!,
        status: "running",
      }),
    });
  };

  it("names a running program and shows its late description on the closed command card", async () => {
    const command = "cd /tmp/cache-test\nMODE='cache'\npython3 check.py";
    const entry = { kind: "execute", status: "running", command } as const;
    running([tool("Bash", entry)]);
    render(<SessionEditor input={input("A")} />);
    const summary = (await screen.findByRole("button", { name: "Copy Command" })).closest("summary")!;
    expect(summary).toHaveTextContent("python3 check.py");
    expect(stream().querySelector(`.${styles.working}`)).toHaveTextContent("Running python3");
    act(() => running([tool("Bash", { ...entry, description: "Check cache fields" })]));
    expect(summary).toHaveTextContent("Check cache fields");
    expect(summary).not.toHaveTextContent("python3");
    expect(summary.closest("details")!.open).toBe(false);
    fireEvent.click(summary);
    expect(stream().querySelector(`.${styles.terminalCommand}`)).toHaveTextContent("python3 check.py");
    expect(stream().querySelector(`.${styles.terminalOutput}`)).toBeNull();
  });

  it("says what the agent does", async () => {
    running([tool("one", { status: "running" })]);
    render(<SessionEditor input={input("A")} />);
    await act(async () => {});
    const status = stream().querySelector<HTMLElement>(`.${styles.working}`)!;
    expect(status).toHaveTextContent("Reading…");

    running([tool("one", { status: "running" }), { type: "agent", text: "Found it" }]);
    await act(async () => {});
    expect(status).toHaveTextContent("Writing…");

    const task = useAgents.getState().tasks.get("A")!;
    act(() => useAgents.setState({ tasks: new Map([["A", { ...task, turnEnded: true }]]) }));
    expect(status).toHaveTextContent("Running a subagent…");
  });
});

describe("opened runs", () => {
  it("stay open while the run grows and when the turn finishes", async () => {
    const asked = {
      type: "user",
      text: "Question",
      attachments: [],
      steered: false,
      sentMs: 1000,
      doneMs: null,
    } as const;
    const setTask = (status: AgentTask["status"]) => ({
      tasks: new Map(useAgents.getState().tasks).set("A", {
        ...useAgents.getState().tasks.get("A")!,
        status,
      }),
    });
    useAgents.setState({
      entries: new Map([["A", [asked, tool("one"), tool("two"), { type: "agent", text: "Interim" }] as AgentEntry[]]]),
      ...setTask("running"),
    });
    render(<SessionEditor input={input("A")} />);
    const toggle = (details: HTMLDetailsElement) => {
      details.open = !details.open;
      fireEvent(details, new Event("toggle"));
    };
    toggle((await screen.findByText("Read 2 files")).closest("details")!);
    act(() =>
      useAgents.setState({
        entries: new Map([
          [
            "A",
            [
              { ...asked, doneMs: 9000 },
              tool("one"),
              tool("two"),
              { type: "agent", text: "Interim" },
              { type: "agent", text: "Done" },
            ] as AgentEntry[],
          ],
        ]),
        ...setTask("ready"),
      }),
    );
    expect(screen.getByText("Read 2 files").closest("details")!.open).toBe(true);
  });
});

describe("folded content", () => {
  it("is rendered for Find in Conversation without painting closed <details> highlights until stepped into", async () => {
    const rectSpy = vi
      .spyOn(Range.prototype, "getClientRects")
      .mockImplementation(() => [new DOMRect(0, 0, 20, 12)] as unknown as DOMRectList);
    const prevCss = (globalThis as { CSS?: unknown }).CSS;
    const prevHighlight = (globalThis as { Highlight?: unknown }).Highlight;
    const highlights = new Map<string, Set<Range>>();
    if (typeof prevHighlight === "undefined") {
      (globalThis as { Highlight?: unknown }).Highlight = Set;
    }
    if (!(prevCss as { highlights?: unknown } | undefined)?.highlights) {
      (globalThis as { CSS?: unknown }).CSS = {
        ...(typeof prevCss === "object" && prevCss ? prevCss : {}),
        highlights,
      };
    }
    try {
      backend.entries.set("A", [
        { type: "thought", text: "Reviewing Changes\n\nConfirm the branch state before rebasing." },
        tool("one", { title: "stop_bash", output: "stopped" }),
        { type: "agent", text: "Confirmed—PR is merged." },
      ]);
      useAgents.setState({ entries: new Map(backend.entries) });
      render(<SessionEditor input={input("A")} />);
      const runSummary = await screen.findByText("Read 1 file");
      const runDetails = runSummary.closest("details")!;
      runDetails.open = true;
      fireEvent(runDetails, new Event("toggle"));

      const thoughtDetails = (await screen.findByText("Reviewing Changes")).closest("details")!;
      expect(thoughtDetails.open).toBe(false);

      fireEvent.focus(runSummary);
      act(() => focusedSession()!.openFind());
      const findBox = await screen.findByLabelText("Find in Conversation");
      fireEvent.change(findBox, { target: { value: "confirm" } });

      const registry = (globalThis as unknown as { CSS: { highlights: Map<string, Set<Range>> } }).CSS.highlights;
      await waitFor(() => expect(screen.getByText("1/2")).toBeInTheDocument());
      await waitFor(() => expect([...(registry.get("agent-find") ?? [])]).toHaveLength(1));
      expect([...(registry.get("agent-find") ?? [])][0]!.startContainer.textContent).toContain("Confirmed");
      expect([...(registry.get("agent-find-current") ?? [])]).toHaveLength(0);

      fireEvent.keyDown(findBox, { key: "Enter" });
      fireEvent.keyDown(findBox, { key: "Enter" });
      fireEvent(thoughtDetails, new Event("toggle"));
      expect(thoughtDetails.open).toBe(true);
      await waitFor(() => expect([...(registry.get("agent-find") ?? [])]).toHaveLength(2));
      expect([...(registry.get("agent-find-current") ?? [])]).toHaveLength(1);
      fireEvent.keyDown(findBox, { key: "Escape" });
      await waitFor(() => expect(registry.has("agent-find")).toBe(false));
      expect(registry.has("agent-find-current")).toBe(false);
    } finally {
      rectSpy.mockRestore();
      (globalThis as { CSS?: unknown }).CSS = prevCss;
      (globalThis as { Highlight?: unknown }).Highlight = prevHighlight;
    }
  });
});

describe("message code blocks", () => {
  it("shows a terminal block as a card, folding long output", async () => {
    const output = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
    backend.entries.set("A", [
      {
        type: "user",
        text: `why?\n\`\`\`terminal zsh\n${output}\n\`\`\`\nthanks`,
        attachments: [],
        images: [],
        sentMs: 1,
        doneMs: 2,
        steered: false,
      },
    ]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    const card = await within(stream()).findByRole("group", { name: "Terminal · zsh" });
    expect(card).toHaveTextContent("20 lines");
    expect(card.querySelector("pre")!.textContent!.split("\n")).toHaveLength(12);
    fireEvent.click(within(card).getByRole("button", { name: "Show 8 more lines" }));
    expect(card.querySelector("pre")!.textContent!.split("\n")).toHaveLength(20);
    expect(within(stream()).getByText(/thanks/)).toBeInTheDocument();
  });
});

describe("message tags", () => {
  it("shows file references as chips that open the file, and skills as tags", async () => {
    backend.entries.set("A", [
      {
        type: "user",
        text: "fix @src/a.ts and run /triage",
        attachments: ["a.ts"],
        images: [],
        sentMs: 1,
        doneMs: 2,
        steered: false,
      },
    ]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    const chip = await within(stream()).findByRole("button", {
      name: "File reference a.ts",
    });
    expect(chip).toHaveTextContent("a.ts");
    expect(chip).toHaveAttribute("data-ref-path", "/project/src/a.ts");
    expect(within(stream()).getByText("/triage")).toHaveClass(chipStyles.command!);
    // Mentioned in the text, so not listed again under it.
    expect(within(stream()).getAllByText("a.ts")).toHaveLength(1);
  });
});

describe("the conversation selection", () => {
  const labels = () =>
    (useContextMenuStore.getState().menu?.items ?? []).flatMap((item) => ("label" in item ? [item.label] : []));
  const select = (node: Node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  };

  it("offers Quote on a right-click, not as a button when the selection ends", async () => {
    render(<SessionEditor input={input("A")} />);
    select(await screen.findByText("Answer A"));
    fireEvent.mouseUp(stream(), { button: 0, clientX: 120, clientY: 90 });
    expect(screen.queryByRole("button", { name: "Quote" })).toBeNull();
    fireEvent.contextMenu(stream(), { clientX: 120, clientY: 90 });
    expect(labels()).toContain("Quote");
  });

  it("offers Copy alone on a right-click without a selection", async () => {
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");
    window.getSelection()!.removeAllRanges();
    fireEvent.contextMenu(stream(), { clientX: 10, clientY: 10 });
    expect(labels()).toEqual(["Copy"]);
  });
});

describe("scrolling", () => {
  it("hides Jump to Latest while the end is visible even when following has stopped", async () => {
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");
    const el = stream();
    let height = 1000;
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => height });
    Object.defineProperty(el, "clientHeight", { configurable: true, value: 400 });
    el.style.paddingBottom = "12px";
    el.scrollTop = 599.75;
    fireEvent.scroll(el);
    fireEvent.wheel(el, { deltaY: -2 });
    const jump = () => screen.queryByRole("button", { name: "Jump to Latest" });
    expect(jump()).toBeNull();
    el.scrollTop = 594;
    fireEvent.scroll(el);
    expect(jump()).toBeNull();
    el.scrollTop = 580;
    fireEvent.scroll(el);
    expect(jump()).toBeInTheDocument();
    // The end moves into view when content shrinks, without a downward gesture.
    height = 980;
    fireEvent.scroll(el);
    expect(jump()).toBeNull();
  });

  it("returns to the end when the user sends a message while scrolled up", async () => {
    const reply = { type: "agent", text: "Initial reply" } as AgentEntry;
    useAgents.setState({ entries: new Map([["A", [reply]]]) });
    render(<SessionEditor input={input("A")} />);
    const el = stream();
    let height = 1000;
    Object.defineProperty(el, "scrollHeight", {
      configurable: true,
      get: () => height,
    });
    Object.defineProperty(el, "clientHeight", {
      configurable: true,
      value: 400,
    });
    el.scrollTop = 600;
    fireEvent.scroll(el);
    fireEvent.wheel(el, { deltaY: -200 });
    el.scrollTop = 200;
    fireEvent.scroll(el);
    expect(screen.getByRole("button", { name: "Jump to Latest" })).toBeInTheDocument();
    height = 1100;
    const sent = {
      type: "user",
      text: "Next",
      attachments: [],
      steered: false,
      sentMs: 1,
      doneMs: null,
    } as AgentEntry;
    act(() => useAgents.setState({ entries: new Map([["A", [reply, sent]]]) }));
    expect(el.scrollTop).toBe(1100);
    expect(screen.queryByRole("button", { name: "Jump to Latest" })).toBeNull();
  });

  /** A stream whose height follows its fold and whose offset is clamped like a browser's. */
  const foldingStream = (openHeight: number) => {
    const el = stream();
    const fold = el.querySelector("details")!;
    const slack = () => parseFloat(el.style.getPropertyValue("--stream-slack")) || 0;
    const height = () => (fold.children.length > 1 ? 1000 + openHeight : 1000) + slack();
    let top = 0;
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: height });
    Object.defineProperty(el, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => Math.max(0, Math.min(top, height() - 400)),
      set: (v: number) => {
        top = Math.max(0, Math.min(v, height() - 400));
      },
    });
    return { el, fold, summary: fold.querySelector("summary")!, slack };
  };

  it("keeps the header of a section opened at the end in place and stops following", async () => {
    backend.entries.set("A", [
      { type: "thought", text: "Weighing it" },
      { type: "agent", text: "Answer A" },
    ]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");
    const { el, summary } = foldingStream(500);
    summary.getBoundingClientRect = () => ({ top: 900 - el.scrollTop }) as DOMRect;
    el.scrollTop = 600;
    fireEvent.scroll(el);
    fireEvent.click(summary);
    expect(el.scrollTop).toBe(600);
    expect(screen.getByRole("button", { name: "Jump to Latest" })).toBeInTheDocument();
    act(() =>
      useAgents.setState({
        entries: new Map([["A", [...backend.entries.get("A")!, { type: "agent", text: "More" }]]]),
      }),
    );
    expect(el.scrollTop).toBe(600);
  });

  it("keeps the header of a section closed at the end in place", async () => {
    backend.entries.set("A", [
      { type: "thought", text: "Weighing it" },
      { type: "agent", text: "Answer A" },
    ]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");
    const { el, fold, summary, slack } = foldingStream(500);
    summary.getBoundingClientRect = () => ({ top: 1200 - el.scrollTop }) as DOMRect;
    fireEvent.click(summary);
    expect(fold.open).toBe(true);
    el.scrollTop = 1100;
    fireEvent.scroll(el);
    // Closing it would pull the end up to 600: room below keeps the header at 100.
    fireEvent.click(summary);
    expect(fold.open).toBe(false);
    expect(el.scrollTop).toBe(1100);
    expect(slack()).toBe(500);
    // Scrolling up takes the room back without moving the content.
    el.scrollTop = 1000;
    fireEvent.scroll(el);
    expect(slack()).toBe(400);
    expect(el.scrollTop).toBe(1000); // Opened again, the section fills that room first: nothing moves and no blank is left below.
    fireEvent.click(summary);
    expect(fold.open).toBe(true);
    expect(slack()).toBe(0);
    expect(el.scrollTop).toBe(1000);
  });

  it.each(["wheel", "touch", "End"])("clears fold space when scrolling down again with %s", async (method) => {
    backend.entries.set("A", [
      { type: "thought", text: "Weighing it" },
      { type: "agent", text: "Answer A" },
    ]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");
    const { el, summary, slack } = foldingStream(60);
    summary.getBoundingClientRect = () => ({ top: 900 - el.scrollTop }) as DOMRect;
    fireEvent.click(summary);
    el.scrollTop = 660;
    fireEvent.scroll(el);
    fireEvent.click(summary);
    expect(slack()).toBe(60);
    // Space on the fold header activates it; only scroll input should release the spacer.
    fireEvent.keyDown(summary, { key: " " });
    expect(slack()).toBe(60);

    if (method === "wheel") fireEvent.wheel(el, { deltaY: 12 });
    else if (method === "touch") {
      fireEvent.touchStart(el, { touches: [{ clientY: 100 }] });
      fireEvent.touchMove(el, { touches: [{ clientY: 88 }] });
    } else fireEvent.keyDown(el, { key: "End" });

    expect(slack()).toBe(0);
    expect(el.scrollTop).toBe(el.scrollHeight - el.clientHeight);
    expect(useAgents.getState().scrollPositions.get("A")?.stick).toBe(true);
  });

  it("scrolls the innermost container under the wheel and never hands it to the conversation", () => {
    const transcript: AgentEntry[] = [tool("live", { status: "running", output: "Tool output" })];
    useAgents.setState({ entries: new Map([["A", transcript]]) });
    render(<SessionEditor input={input("A")} />);
    const el = stream();
    Object.defineProperty(el, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(el, "clientHeight", { configurable: true, value: 400 });
    el.scrollTop = 600;
    fireEvent.scroll(el);
    const output = screen.getByText("Tool output");
    output.style.overflowY = "auto";
    Object.defineProperty(output, "scrollHeight", { configurable: true, value: 300 });
    Object.defineProperty(output, "clientHeight", { configurable: true, value: 100 });
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    // At its top, scrolling up over it stays with it.
    output.scrollTop = 0;
    expect(fireEvent.wheel(output, { deltaY: -4 })).toBe(false);
    now = 1000;
    output.scrollTop = 100;
    expect(fireEvent.wheel(output, { deltaY: -4 })).toBe(true);
    expect(screen.queryByRole("button", { name: "Jump to Latest" })).toBeNull();
    // A large pixel delta stops at the output boundary in either direction.
    expect(fireEvent.wheel(output, { deltaY: 150 })).toBe(false);
    expect(output.scrollTop).toBe(200);
    expect(fireEvent.wheel(output, { deltaY: -250 })).toBe(false);
    expect(output.scrollTop).toBe(0);
    // A gesture that started in the conversation stays there when the output slides under it.
    now = 2000;
    expect(fireEvent.wheel(el, { deltaY: -4 })).toBe(true);
    now = 2050;
    output.scrollTop = 0;
    expect(fireEvent.wheel(output, { deltaY: -4 })).toBe(true);
  });

  it("keeps following when the view grows taller and the browser pulls the offset back", () => {
    useAgents.setState({
      entries: new Map([["A", [{ type: "agent", text: "Initial reply" }]]]),
    });
    render(<SessionEditor input={input("A")} />);
    const el = stream();
    let height = 1000;
    let viewport = 400;
    Object.defineProperty(el, "scrollHeight", {
      configurable: true,
      get: () => height,
    });
    Object.defineProperty(el, "clientHeight", {
      configurable: true,
      get: () => viewport,
    });
    el.scrollTop = 600;
    fireEvent.scroll(el);
    // The composer shrank after sending: the end moved up and the offset was clamped to it.
    viewport = 500;
    el.scrollTop = 500;
    fireEvent.scroll(el);
    expect(screen.queryByRole("button", { name: "Jump to Latest" })).toBeNull();
    height = 1200;
    act(() =>
      useAgents.setState({
        entries: new Map([["A", [{ type: "agent", text: "Streaming" }]]]),
      }),
    );
    expect(el.scrollTop).toBe(1200);
  });

  it.each(["wheel", "touch", "ArrowUp", "PageUp", "Home", "Shift+Space"])(
    "releases following before an upward %s scroll, even within the bottom threshold",
    async (method) => {
      useAgents.setState({
        entries: new Map([["A", [{ type: "agent", text: "Initial reply" }]]]),
      });
      render(<SessionEditor input={input("A")} />);
      const el = stream();
      let height = 1000;
      Object.defineProperty(el, "scrollHeight", {
        configurable: true,
        get: () => height,
      });
      Object.defineProperty(el, "clientHeight", {
        configurable: true,
        value: 400,
      });
      el.scrollTop = 600;
      fireEvent.scroll(el);
      if (method === "wheel") fireEvent.wheel(el, { deltaY: -4 });
      if (method === "touch") {
        fireEvent.touchStart(el, { touches: [{ clientY: 100 }] });
        fireEvent.touchMove(el, { touches: [{ clientY: 110 }] });
      }
      if (["ArrowUp", "PageUp", "Home"].includes(method)) fireEvent.keyDown(el, { key: method });
      if (method === "Shift+Space") fireEvent.keyDown(el, { key: " ", shiftKey: true });
      // A chunk can land before the browser dispatches the scroll event.
      height = 1004;
      act(() =>
        useAgents.setState({
          entries: new Map([["A", [{ type: "agent", text: "Streaming" }]]]),
        }),
      );
      expect(el.scrollTop).toBe(600);
      el.scrollTop = 588;
      fireEvent.scroll(el);
      // A queued event at the same offset must not re-enable following near the bottom.
      fireEvent.scroll(el);
      el.scrollTop = 592;
      fireEvent.scroll(el);
      height = 1008;
      act(() =>
        useAgents.setState({
          entries: new Map([["A", [{ type: "agent", text: "More streaming" }]]]),
        }),
      );
      expect(el.scrollTop).toBe(592);
      expect(screen.getByRole("button", { name: "Jump to Latest" })).toBeInTheDocument();
      // Scrolling down to the end resumes following.
      fireEvent.wheel(el, { deltaY: 12 });
      el.scrollTop = 608;
      fireEvent.scroll(el);
      height = 1100;
      act(() =>
        useAgents.setState({
          entries: new Map([["A", [{ type: "agent", text: "Latest" }]]]),
        }),
      );
      expect(el.scrollTop).toBe(1100);
    },
  );

  it("does not move the viewport while the scrollbar is held during streaming", () => {
    useAgents.setState({
      entries: new Map([["A", [{ type: "agent", text: "Initial reply" }]]]),
    });
    render(<SessionEditor input={input("A")} />);
    const el = stream();
    let height = 1000;
    Object.defineProperty(el, "scrollHeight", {
      configurable: true,
      get: () => height,
    });
    Object.defineProperty(el, "clientHeight", {
      configurable: true,
      value: 400,
    });
    el.scrollTop = 600;
    fireEvent.scroll(el);
    fireEvent.pointerDown(el);
    height = 1100;
    act(() =>
      useAgents.setState({
        entries: new Map([["A", [{ type: "agent", text: "Streaming" }]]]),
      }),
    );
    expect(el.scrollTop).toBe(600);
    el.scrollTop = 588;
    fireEvent.scroll(el);
    fireEvent.pointerUp(window);
    height = 1200;
    act(() =>
      useAgents.setState({
        entries: new Map([["A", [{ type: "agent", text: "More streaming" }]]]),
      }),
    );
    expect(el.scrollTop).toBe(588);
  });

  it("keeps following when an inner tool output consumes the upward wheel", () => {
    const transcript: AgentEntry[] = [tool("live", { status: "running", output: "Tool output" })];
    useAgents.setState({ entries: new Map([["A", transcript]]) });
    render(<SessionEditor input={input("A")} />);
    const el = stream();
    const output = screen.getByText("Tool output");
    let height = 1000;
    Object.defineProperty(el, "scrollHeight", {
      configurable: true,
      get: () => height,
    });
    Object.defineProperty(el, "clientHeight", {
      configurable: true,
      value: 400,
    });
    output.style.overflowY = "auto";
    Object.defineProperty(output, "scrollHeight", { configurable: true, value: 300 });
    Object.defineProperty(output, "clientHeight", { configurable: true, value: 100 });
    output.scrollTop = 100;
    el.scrollTop = 600;
    fireEvent.scroll(el);
    fireEvent.wheel(output, { deltaY: -4 });
    height = 1100;
    act(() =>
      useAgents.setState({
        entries: new Map([["A", [...transcript, { type: "agent", text: "Streaming" }]]]),
      }),
    );
    expect(el.scrollTop).toBe(1100);
    expect(screen.queryByRole("button", { name: "Jump to Latest" })).toBeNull();
  });

  it("hides Jump to Latest and follows new replies after retracting the conversation", async () => {
    render(<SessionEditor input={input("A")} />);
    const el = stream();
    let height = 1000;
    Object.defineProperty(el, "scrollHeight", {
      configurable: true,
      get: () => height,
    });
    Object.defineProperty(el, "clientHeight", {
      configurable: true,
      value: 400,
    });
    fireEvent.wheel(el);
    el.scrollTop = 100;
    fireEvent.scroll(el);
    expect(screen.getByRole("button", { name: "Jump to Latest" })).toBeInTheDocument();
    height = 400;
    act(() => useAgents.setState({ entries: new Map([["A", []]]) }));
    expect(screen.queryByRole("button", { name: "Jump to Latest" })).toBeNull();
    height = 1400;
    act(() =>
      useAgents.setState({
        entries: new Map([["A", [{ type: "agent", text: "New reply" }]]]),
      }),
    );
    expect(el.scrollTop).toBe(1400);
    expect(screen.queryByRole("button", { name: "Jump to Latest" })).toBeNull();
  });

  it("defers prepending during a pointer drag and preserves the first row's viewport position", async () => {
    const entries = Array.from({ length: 90 }, (_, i): AgentEntry => ({ type: "agent", text: `History ${i}` }));
    useAgents.setState({ entries: new Map([["A", entries]]) });
    const view = render(<SessionEditor input={input("A")} />);
    const el = stream();
    Object.defineProperty(el, "scrollHeight", {
      configurable: true,
      value: 3000,
    });
    Object.defineProperty(el, "clientHeight", {
      configurable: true,
      value: 400,
    });
    // Give the conversation a new tail while the scrollbar is held.
    fireEvent.pointerDown(el);
    act(() =>
      useAgents.setState({
        entries: new Map([["A", [...entries, ...entries.map((e, i) => ({ ...e, text: `New ${i}` }) as AgentEntry)]]]),
      }),
    );
    el.scrollTop = 20;
    fireEvent.scroll(el);
    const count = el.children.length;
    const first = el.firstElementChild!;
    const top = vi.spyOn(first, "getBoundingClientRect");
    top.mockReturnValue({ top: 100 } as DOMRect);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
    });
    expect(el.children.length).toBe(count);
    // Its old top is measured at release, then shifts down when rows are inserted.
    top.mockReturnValueOnce({ top: 100 } as DOMRect).mockReturnValue({ top: 500 } as DOMRect);
    fireEvent.pointerUp(window);
    await waitFor(() => expect(el.children.length).toBeGreaterThan(count));
    expect(el.scrollTop).toBe(420);
    view.unmount();
  });

  it("keeps following the end when the offset moves back without the user scrolling", async () => {
    render(<SessionEditor input={input("A")} />);
    expect(await screen.findByText("Answer A")).toBeInTheDocument();
    const el = stream();
    let height = 1000;
    Object.defineProperty(el, "scrollHeight", {
      configurable: true,
      get: () => height,
    });
    Object.defineProperty(el, "clientHeight", {
      configurable: true,
      value: 400,
    });
    el.scrollTop = 600;
    fireEvent.scroll(el);
    // The conversation grew after it was scrolled to the end, or WebKit moved the offset back
    // while rows laid out: both change the content height.
    height = 1300;
    el.scrollTop = 600;
    fireEvent.scroll(el);
    expect(el.scrollTop).toBe(1300);
    expect(screen.queryByRole("button", { name: "Jump to Latest" })).toBeNull();
    // Scrolling up with the wheel leaves the end.
    fireEvent.wheel(el);
    el.scrollTop = 600;
    fireEvent.scroll(el);
    expect(el.scrollTop).toBe(600);
    expect(await screen.findByRole("button", { name: "Jump to Latest" })).toBeInTheDocument();
  });

  it("leaves the end for a scroll that no layout caused, as dragging the scrollbar thumb", async () => {
    render(<SessionEditor input={input("A")} />);
    expect(await screen.findByText("Answer A")).toBeInTheDocument();
    const el = stream();
    Object.defineProperty(el, "scrollHeight", {
      configurable: true,
      value: 1000,
    });
    Object.defineProperty(el, "clientHeight", {
      configurable: true,
      value: 400,
    });
    el.scrollTop = 600;
    fireEvent.scroll(el);
    el.scrollTop = 0;
    fireEvent.scroll(el);
    expect(el.scrollTop).toBe(0);
    expect(await screen.findByRole("button", { name: "Jump to Latest" })).toBeInTheDocument();
  });

  async function scrollAway(top: number) {
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");
    const el = stream();
    Object.defineProperties(el, {
      scrollHeight: { configurable: true, value: 1000 },
      clientHeight: { configurable: true, value: 400 },
      scrollTo: { configurable: true, value: vi.fn() },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (value: number) => {
          top = Math.min(value, 600);
        },
      },
    });
    fireEvent.wheel(el, { deltaY: -1 });
    fireEvent.scroll(el);
    return { el, jump: await screen.findByRole("button", { name: "Jump to Latest" }) };
  }

  it("scrolls smoothly back to the latest message within one viewport", async () => {
    const { el, jump } = await scrollAway(300);
    fireEvent.click(jump);
    expect(el.scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: "smooth" });
    expect(screen.queryByRole("button", { name: "Jump to Latest" })).toBeNull();
  });

  it.each([false, true])("refreshes a far jump only while still following (wheel up: %s)", async (wheelUp) => {
    const { el, jump } = await scrollAway(100);
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    try {
      fireEvent.click(jump);
      expect(el.scrollTo).not.toHaveBeenCalled();
      expect(el.scrollTop).toBe(600);
      expect(screen.queryByRole("button", { name: "Jump to Latest" })).toBeNull();
      if (wheelUp) fireEvent.wheel(el, { deltaY: -1 });
      const writes = vi.spyOn(el, "scrollTop", "set");
      act(() => vi.advanceTimersToNextFrame());
      if (wheelUp) expect(writes).not.toHaveBeenCalled();
      else expect(writes).toHaveBeenCalledWith(599);
      expect(el.scrollTop).toBe(600);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("tool calls", () => {
  it("summarizes a finished Codex command and expands to the exact script", () => {
    const command = "cat docs/ARCHITECTURE.md; cat Cargo.toml; git status --short";
    const entry = tool("command", { kind: "execute", command, output: "done" });
    useAgents.setState({ entries: new Map([["A", [entry]]]) });
    render(<SessionEditor input={input("A")} />);
    const summary = screen.getByText("Read docs/ARCHITECTURE.md, Cargo.toml · Check Git status").closest("summary")!;
    expect(summary.closest("details")!.open).toBe(false);
    fireEvent.click(summary);
    expect(stream().querySelector(`.${styles.terminalCommand}`)).toHaveTextContent(command);
  });

  it.each(["pnpm dev:app", null])("renders ANSI diagnostics with command %s", (command) => {
    const output = "\x1b[1m\x1b[33mwarning\x1b[0m: 未使用的字段\n\x1b[94m12 |\x1b[0m authors";
    const entry = tool("cargo", { kind: "execute", status: "running", command, output });
    useAgents.setState({ entries: new Map([["A", [entry]]]) });
    render(<SessionEditor input={input("A")} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy Command" }).closest("summary")!);
    const warning = screen.getByText("warning");
    expect(warning.style.color).toBe("var(--ansi-yellow)");
    expect(warning.closest("pre")?.textContent).toBe("warning: 未使用的字段\n12 | authors");
  });

  it.each(["pending", "running"] as const)("keeps %s tools in their run, named on its summary", async (status) => {
    backend.entries.set("A", [tool("done one"), tool("done two"), tool("live", { status, output: "Reading files…" })]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    const summary = (await screen.findByText("Read 3 files")).closest("summary")!;
    expect(summary.closest("details")!).toHaveClass(styles.processRun!);
    expect(summary.closest("details")!.open).toBe(false);
    expect(summary.querySelector(`.${styles.processCurrent}`)).toHaveTextContent("live");
    expect(screen.queryByText("Reading files…")).toBeNull();
  });

  it("folds consecutive exploration, edits and commands into one collapsed row", async () => {
    const edit = (id: string) =>
      tool(id, {
        kind: "edit",
        diffs: [{ path: "/project/a.ts", added: 2, removed: 1 }],
      });
    backend.entries.set("A", [
      tool("r1", { kind: "read" }),
      tool("s1", { kind: "search" }),
      edit("one"),
      edit("two"),
      tool("cmd", { kind: "execute", title: "pnpm test" }),
      { type: "agent", text: "Answer A" },
    ]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    const summary = await screen.findByText("Edited 1 file · Ran 1 command · 2 other actions");
    const fold = summary.closest("details")!;
    expect(fold).toHaveClass(styles.processRun!);
    expect(fold.open).toBe(false);
    expect(fold).toHaveTextContent("+4");
    expect(fold).toHaveTextContent("−2");
    expect(screen.queryByText("pnpm test")).toBeNull();
  });
});

describe("a pending question", () => {
  it("shows the whole question once inline, with every answer, and sends the chosen one", async () => {
    const question =
      'Scenario 4 ("follows the TR") still leaves the "About your request" section empty after two rewrites.\nHow should we continue?';
    const entries: AgentEntry[] = [
      {
        type: "permission",
        id: 7,
        title: question,
        options: [
          {
            id: "a",
            name: "Ship it as is and record it (Recommended)",
            kind: "allow_once",
          },
          { id: "b", name: "Detect the request in code", kind: "allow_once" },
          { id: "c", name: "Skip", kind: "reject_once" },
        ],
        chosen: null,
      },
    ];
    backend.entries.set("A", entries);
    backend.answers = [];
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    const card = await screen.findByRole("region", {
      name: "Allow tool call?",
    });
    expect(within(card).getByText(question.replaceAll("\n", " "))).toBeInTheDocument();
    expect(screen.getAllByText(question.replaceAll("\n", " "))).toHaveLength(1);
    const answers = within(card).getAllByRole("button");
    expect(answers.map((b) => b.textContent)).toEqual([
      "Ship it as is and record it (Recommended)",
      "Detect the request in code",
      "Skip",
    ]);
    fireEvent.click(answers[1]!);
    await waitFor(() => expect(backend.answers).toEqual([["A", 7, "b"]]));
  });
});

describe("an asynchronous Codex question", () => {
  beforeEach(() => {
    backend.questionAnswers = [];
    backend.questionError = null;
  });

  function freeQuestion() {
    const answerKey = JSON.stringify(["request_user_input_async", "free", 0]);
    const entry: AgentEntry = {
      type: "question",
      id: "free",
      title: "What deadline?",
      chosen: null,
      questions: [{ answerKey, header: "", question: "What deadline?", multiSelect: false, options: [] }],
    };
    backend.entries.set("A", [entry]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    return answerKey;
  }

  it("accepts a typed answer without suggested choices", async () => {
    const answerKey = freeQuestion();
    const card = await screen.findByRole("form", { name: "What deadline?" });
    expect(within(card).queryByRole("radio")).toBeNull();
    const submit = within(card).getByRole("button", { name: "Submit" });
    expect(submit).toBeDisabled();
    fireEvent.change(within(card).getByPlaceholderText("Type your answer"), { target: { value: "Tomorrow" } });
    fireEvent.click(submit);
    await waitFor(() =>
      expect(backend.questionAnswers).toEqual([["A", "free", JSON.stringify({ [answerKey]: ["Tomorrow"] })]]),
    );
  });

  it("keeps line breaks and Markdown in a typed answer", async () => {
    const answerKey = freeQuestion();
    const card = await screen.findByRole("form", { name: "What deadline?" });
    const field = within(card).getByPlaceholderText("Type your answer");
    expect(field.tagName).toBe("TEXTAREA");
    fireEvent.change(field, { target: { value: "**Friday**\n- after review" } });
    // Shift+Enter and an input method's Enter are left to the field: nothing is sent.
    expect(fireEvent.keyDown(field, { key: "Enter", shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(field, { key: "Enter", isComposing: true })).toBe(true);
    expect(backend.questionAnswers).toEqual([]);
    expect(fireEvent.keyDown(field, { key: "Enter" })).toBe(false);
    await waitFor(() =>
      expect(backend.questionAnswers).toEqual([
        ["A", "free", JSON.stringify({ [answerKey]: ["**Friday**\n- after review"] })],
      ]),
    );
  });

  it("waits above the composer at its width, while a blocking question sits in the conversation", async () => {
    freeQuestion();
    const card = await screen.findByRole("form", { name: "What deadline?" });
    expect(card).toHaveClass(styles.questionCardPinned!);
    const blocking = {
      type: "permission",
      id: 100,
      title: "Blocking question",
      options: [],
      chosen: null,
      questions: [{ header: "", question: "Blocking question", multiSelect: false, options: [] }],
    } as AgentEntry;
    act(() => useAgents.setState({ entries: new Map([["A", [blocking]]]) }));
    expect(await screen.findByRole("form", { name: "Blocking question" })).not.toHaveClass(styles.questionCardPinned!);
  });

  it("uses the same pinned container for ACP forms as asynchronous questions", async () => {
    const entry: AgentEntry = {
      type: "permission",
      id: 101,
      title: "Project details",
      options: [],
      chosen: null,
      form: { fields: [{ name: "project", title: "Project name", kind: "text", required: true }] },
    };
    backend.entries.set("A", [entry]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    expect(await screen.findByRole("form", { name: "Project details" })).toHaveClass(styles.questionCardPinned!);
  });

  it("skips without submitting an answer", async () => {
    freeQuestion();
    const card = await screen.findByRole("form", { name: "What deadline?" });
    fireEvent.click(within(card).getByRole("button", { name: "Skip" }));
    await waitFor(() => expect(backend.questionAnswers).toEqual([["A", "free", null]]));
  });

  it("preserves a draft while a blocking question takes priority", async () => {
    freeQuestion();
    const card = await screen.findByRole("form", { name: "What deadline?" });
    fireEvent.change(within(card).getByPlaceholderText("Type your answer"), { target: { value: "Tomorrow" } });
    const asyncEntry = backend.entries.get("A")![0]!;
    const blocking = {
      type: "permission",
      id: 100,
      title: "Blocking question",
      options: [],
      chosen: null,
      questions: [{ header: "", question: "Blocking question", multiSelect: false, options: [] }],
    } as AgentEntry;
    act(() => useAgents.setState({ entries: new Map([["A", [asyncEntry, blocking]]]) }));
    expect(await screen.findByRole("form", { name: "Blocking question" })).toBeInTheDocument();
    act(() =>
      useAgents.setState({
        entries: new Map([["A", [asyncEntry, { ...blocking, chosen: "Cancelled" } as AgentEntry]]]),
      }),
    );
    const restored = await screen.findByRole("form", { name: "What deadline?" });
    expect(within(restored).getByPlaceholderText("Type your answer")).toHaveValue("Tomorrow");
  });

  it("hides the card while its task is archived", async () => {
    freeQuestion();
    await screen.findByRole("form", { name: "What deadline?" });
    act(() =>
      useAgents.setState((s) => ({ tasks: new Map(s.tasks).set("A", { ...s.tasks.get("A")!, status: "archived" }) })),
    );
    expect(screen.queryByRole("form", { name: "What deadline?" })).toBeNull();
  });

  it("keeps the typed answer after a failed submission and allows retry", async () => {
    freeQuestion();
    const card = await screen.findByRole("form", { name: "What deadline?" });
    fireEvent.change(within(card).getByPlaceholderText("Type your answer"), { target: { value: "Tomorrow" } });
    backend.questionError = "reply unavailable";
    fireEvent.click(within(card).getByRole("button", { name: "Submit" }));
    expect(await within(card).findByRole("alert")).toHaveTextContent("reply unavailable");
    expect(within(card).getByPlaceholderText("Type your answer")).toHaveValue("Tomorrow");
    backend.questionError = null;
    fireEvent.click(within(card).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(backend.questionAnswers).toHaveLength(2));
    expect(within(card).queryByRole("alert")).toBeNull();
  });

  it.each(["running", "ready"] as const)("offers answers while the task is %s", async (status) => {
    const answerKey = JSON.stringify(["request_user_input_async", "call-1", 0]);
    const question: AgentEntry = {
      type: "question",
      id: "call-1",
      title: "Include retries?",
      chosen: null,
      questions: [
        {
          answerKey,
          header: "",
          question: "Include retries?",
          multiSelect: false,
          options: [
            { label: "Yes", description: "", preview: null },
            { label: "No", description: "", preview: null },
          ],
        },
      ],
    };
    backend.questionAnswers = [];
    backend.entries.set("A", [{ type: "agent", text: "I can continue while you decide." }, question]);
    useAgents.setState((s) => ({
      entries: new Map(backend.entries),
      tasks: new Map(s.tasks).set("A", { ...s.tasks.get("A")!, status }),
    }));
    render(<SessionEditor input={input("A")} />);
    const card = await screen.findByRole("form", { name: "Include retries?" });
    fireEvent.click(within(card).getByRole("radio", { name: /^Yes/ }));
    fireEvent.click(within(card).getByRole("button", { name: "Submit" }));
    await waitFor(() =>
      expect(backend.questionAnswers).toEqual([["A", "call-1", JSON.stringify({ [answerKey]: ["Yes"] })]]),
    );
  });
});

describe("a settled question or form record", () => {
  it("wraps long choices inline and folds long or multi-question context", async () => {
    const longQuestion =
      "When creating a worktree for a nested repository inside an open parent folder, where should new worktrees be placed by default?";
    const longChoice = "Keep current default location; rely on auto-exclusion (Recommended)";
    const shortQuestion = "Update existing workspace settings?";
    const shortChoice = "Yes, migrate open projects automatically on startup";
    const asyncQuestion = "How should retries handle stale snapshots?";
    const asyncChoice = "Read latest content from disk and re-verify checksums before retrying";

    backend.entries.set("A", [
      {
        type: "permission",
        id: 21,
        title: longQuestion,
        options: [
          { id: "submit", name: "Submit", kind: "allow_once" },
          { id: "cancel", name: "Cancel", kind: "reject_once" },
        ],
        questions: [{ header: "Worktree location", question: longQuestion, multiSelect: false, options: [] }],
        chosen: longChoice,
      },
      {
        type: "permission",
        id: 22,
        title: shortQuestion,
        options: [{ id: "submit", name: "Submit", kind: "allow_once" }],
        questions: [{ header: "", question: shortQuestion, multiSelect: false, options: [] }],
        chosen: shortChoice,
      },
      {
        type: "permission",
        id: 23,
        title: "Please answer the following questions.",
        options: [],
        questions: [
          { header: "Layout", question: "Which layout should we use?", multiSelect: false, options: [] },
          { header: "Checks", question: "Which checks should run?", multiSelect: true, options: [] },
        ],
        chosen: "Compact table; Verify clean index and validate git version",
      },
      {
        type: "question",
        id: "async-24",
        title: asyncQuestion,
        questions: [{ answerKey: "q1", header: "", question: asyncQuestion, multiSelect: false, options: [] }],
        chosen: `${asyncQuestion}: ${asyncChoice}`,
      },
      {
        type: "question",
        id: "async-25",
        title: "Include optional benchmarks?",
        questions: [
          { answerKey: "q2", header: "", question: "Include optional benchmarks?", multiSelect: false, options: [] },
        ],
        chosen: "Skipped",
      },
    ]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);

    // Long single question: choice rendered inline in full, question folded until expanded.
    const longRegion = await screen.findByRole("region", { name: longQuestion });
    const longAnswer = within(longRegion).getByText(longChoice);
    expect(longAnswer).toHaveClass(styles.questionRecordAnswer!);
    expect(longAnswer).not.toHaveClass(styles.questionRecordDismissed!);
    const longDetails = longRegion.querySelector("details")!;
    expect(longDetails).not.toBeNull();
    expect(longDetails.open).toBe(false);
    expect(longRegion.querySelector(`.${styles.questionRecordContext}`)).toBeNull();
    fireEvent.click(longDetails.querySelector("summary")!);
    expect(longDetails.open).toBe(true);
    expect(
      within(longRegion.querySelector<HTMLElement>(`.${styles.questionRecordContext}`)!).getByText(longQuestion),
    ).toBeInTheDocument();

    // Short single question: question sits inline above choice without a fold.
    const shortRegion = within(stream()).getByRole("region", { name: shortQuestion });
    expect(shortRegion.querySelector("details")).toBeNull();
    expect(
      within(shortRegion).getByText(shortQuestion).closest(`.${styles.questionRecordInlinePrompt}`),
    ).not.toBeNull();
    expect(within(shortRegion).getByText(shortChoice)).toHaveClass(styles.questionRecordAnswer!);

    // Multi-question record: folds all questions under a count + headers summary.
    const multiRegion = within(stream()).getByRole("region", { name: "Please answer the following questions." });
    expect(within(multiRegion).getByText("2 questions · Layout, Checks")).toBeInTheDocument();
    expect(within(multiRegion).getByText("Compact table; Verify clean index and validate git version")).toHaveClass(
      styles.questionRecordAnswer!,
    );
    fireEvent.click(multiRegion.querySelector("summary")!);
    expect(within(multiRegion).getByText("Which layout should we use?")).toBeInTheDocument();
    expect(within(multiRegion).getByText("Which checks should run?")).toBeInTheDocument();

    // Async single question: strips the duplicated "${question}: " prefix and wraps the choice.
    const asyncRegion = within(stream()).getByRole("region", { name: asyncQuestion });
    expect(
      within(asyncRegion).getByText(asyncQuestion).closest(`.${styles.questionRecordInlinePrompt}`),
    ).not.toBeNull();
    expect(within(asyncRegion).getByText(asyncChoice)).toHaveClass(styles.questionRecordAnswer!);

    // Skipped async question: marked dismissed.
    const skippedRegion = within(stream()).getByRole("region", { name: "Include optional benchmarks?" });
    expect(within(skippedRegion).getByText("Skipped")).toHaveClass(styles.questionRecordDismissed!);
  });

  it("renders Markdown tables and inline code in settled question records", async () => {
    const tableQuestion = ["Re-scanned `acme-api`.", "", "| # | Branch |", "|---:|---|", "| 1 | `fix/scroll` |"].join(
      "\n",
    );
    const inlineCodeQuestion = "Update `tsconfig.json`?";
    backend.entries.set("A", [
      {
        type: "permission",
        id: 26,
        title: tableQuestion,
        options: [{ id: "submit", name: "Submit", kind: "allow_once" }],
        questions: [{ header: "Question", question: tableQuestion, multiSelect: false, options: [] }],
        chosen: "Cancel (delete nothing)",
      },
      {
        type: "permission",
        id: 27,
        title: inlineCodeQuestion,
        options: [{ id: "submit", name: "Submit", kind: "allow_once" }],
        questions: [{ header: "", question: inlineCodeQuestion, multiSelect: false, options: [] }],
        chosen: "Yes",
      },
    ]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);

    const tableRegion = await screen.findByRole("region", { name: /Re-scanned `acme-api`\./ });
    fireEvent.click(tableRegion.querySelector("summary")!);
    const context = tableRegion.querySelector<HTMLElement>(`.${styles.questionRecordContext}`)!;
    expect(context.querySelector("table")).not.toBeNull();
    expect([...context.querySelectorAll("th")].map((th) => th.textContent)).toEqual(["#", "Branch"]);
    expect([...context.querySelectorAll("td")].map((td) => td.textContent)).toEqual(["1", "fix/scroll"]);
    expect(context.querySelector("td code")?.textContent).toBe("fix/scroll");

    const inlineRegion = within(stream()).getByRole("region", { name: inlineCodeQuestion });
    expect(inlineRegion.querySelector(`.${styles.questionRecordInlinePrompt} code`)?.textContent).toBe("tsconfig.json");
  });
});

describe("a pending AskUserQuestion", () => {
  it("renders Markdown tables, inline code, and emphasis in pending question prompts", async () => {
    const prompt = [
      "Re-scanned `acme-api` for merged branches.",
      "",
      "| # | Branch | PR |",
      "|---:|---|---:|",
      "| 1 | `fix/scroll` | #412 |",
      "",
      "**#1** is dirty. What would you like to do?",
    ].join("\n");
    backend.entries.set("A", [
      {
        type: "permission",
        id: 12,
        title: prompt,
        chosen: null,
        options: [
          { id: "submit", name: "Submit", kind: "allow_once" },
          { id: "cancel", name: "Cancel", kind: "reject_once" },
        ],
        questions: [
          {
            header: "Question",
            question: prompt,
            multiSelect: false,
            options: [
              { label: "Cancel (delete nothing) (Recommended)", description: "", preview: null },
              { label: "Delete anyway", description: "", preview: null },
            ],
          },
        ],
      },
    ]);
    backend.answers = [];
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);

    const card = await screen.findByRole("form", { name: /Re-scanned `acme-api` for merged branches\./ });
    const table = card.querySelector("table")!;
    expect(table).not.toBeNull();
    expect([...table.querySelectorAll("th")].map((th) => th.textContent)).toEqual(["#", "Branch", "PR"]);
    expect([...table.querySelectorAll("td")].map((td) => td.textContent)).toEqual(["1", "fix/scroll", "#412"]);
    expect([...card.querySelectorAll("code")].map((code) => code.textContent)).toEqual(["acme-api", "fix/scroll"]);
    expect(card.querySelector("strong")?.textContent).toBe("#1");

    fireEvent.click(within(card).getByRole("radio", { name: /^Cancel \(delete nothing\)/ }));
    fireEvent.click(within(card).getByRole("button", { name: "Submit" }));
    await waitFor(() =>
      expect(backend.answers).toEqual([
        ["A", 12, JSON.stringify({ [prompt]: ["Cancel (delete nothing) (Recommended)"] })],
      ]),
    );
  });
  it("keeps separate answers for Codex question ids with identical wording", async () => {
    backend.entries.set("A", [
      {
        type: "permission",
        id: 11,
        title: "Which?",
        chosen: null,
        options: [],
        questions: ["first", "second"].map((answerKey, index) => ({
          answerKey,
          header: answerKey,
          question: "Which?",
          multiSelect: false,
          options: [
            {
              label: index === 0 ? "One" : "Two",
              description: "",
              preview: null,
            },
          ],
        })),
      },
    ]);
    backend.answers = [];
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    const card = await screen.findByRole("form", { name: "Which?" });
    fireEvent.click(within(card).getByRole("radio", { name: /^One/ }));
    fireEvent.click(within(card).getByRole("tab", { name: "second" }));
    fireEvent.click(within(card).getByRole("radio", { name: /^Two/ }));
    fireEvent.click(within(card).getByRole("button", { name: "Submit" }));
    await waitFor(() =>
      expect(backend.answers).toEqual([["A", 11, JSON.stringify({ first: ["One"], second: ["Two"] })]]),
    );
  });

  it("shows one question at a time with tabs and sends all answers at once", async () => {
    backend.entries.set("A", [
      {
        type: "permission",
        id: 9,
        title: "Which layout?",
        options: [{ id: "reject", name: "Skip", kind: "reject_once" }],
        questions: [
          {
            header: "Layout",
            question: "Which layout?",
            multiSelect: false,
            options: [
              {
                label: "Table (Recommended)",
                description: "One row per check",
                preview: null,
              },
              {
                label: "List",
                description: "Grouped under headings",
                preview: null,
              },
            ],
          },
          {
            header: "Checks",
            question: "Which checks?",
            multiSelect: true,
            options: [
              { label: "Disk", description: "", preview: null },
              { label: "Updates", description: "", preview: null },
            ],
          },
        ],
        chosen: null,
      },
    ]);
    backend.answers = [];
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    const card = await screen.findByRole("form", { name: "Which layout?" });
    expect(screen.queryByRole("alert")).toBeNull();
    const tabs = within(card).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Layout", "Checks"]);
    const panel = within(card).getByRole("tabpanel", { name: "Layout" });
    expect(panel).toHaveAttribute("tabindex", "0");
    expect(tabs[0]).toHaveAttribute("aria-controls", panel.id);
    tabs[0]!.focus();
    fireEvent.keyDown(tabs[0]!, { key: "ArrowLeft" });
    expect(tabs[1]).toHaveFocus();
    expect(tabs[1]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(tabs[1]!, { key: "Home" });
    expect(tabs[0]).toHaveFocus();
    // Every question stays mounted (one grid cell), so switching tabs keeps the card's height.
    expect(card.querySelectorAll('[role="tabpanel"]')).toHaveLength(2);
    expect(within(card).getByText("One row per check")).toBeTruthy();
    expect(within(card).getByText("Recommended")).toBeTruthy();
    // Only the first question is on screen; the second waits behind its tab.
    expect(within(card).queryByRole("checkbox", { name: /^Disk/ })).toBeNull();
    const submit = within(card).getByRole("button", { name: "Submit" });
    fireEvent.click(within(card).getByRole("radio", { name: /^List/ }));
    expect(submit).toHaveProperty("disabled", true);
    // Picking an option completes the single-select question: the next one opens, focused.
    expect(within(card).getByRole("tab", { name: "Checks" })).toHaveAttribute("aria-selected", "true");
    expect(within(card).getByRole("tabpanel", { name: "Checks" })).toHaveFocus();
    // Paging back keeps the answer; picking again stays for review instead of advancing again.
    fireEvent.click(within(card).getByRole("tab", { name: "Layout" }));
    expect(within(card).getByRole("radio", { name: /^List/ })).toHaveProperty("checked", true);
    fireEvent.click(within(card).getByRole("tab", { name: "Checks" }));
    fireEvent.click(within(card).getByRole("checkbox", { name: /^Disk/ }));
    fireEvent.click(within(card).getByRole("checkbox", { name: /^Other/ }));
    expect(submit).toHaveProperty("disabled", true);
    fireEvent.change(within(card).getByPlaceholderText("Type your answer"), {
      target: { value: "GPU temps" },
    });
    fireEvent.click(submit);
    await waitFor(() =>
      expect(backend.answers).toEqual([
        [
          "A",
          9,
          JSON.stringify({
            "Which layout?": ["List"],
            "Which checks?": ["Disk", "GPU temps"],
          }),
        ],
      ]),
    );
  });

  it("picks options with number keys, previews the picked or hovered one, and skips with Escape", async () => {
    backend.entries.set("A", [
      {
        type: "permission",
        id: 10,
        title: "Which layout?",
        options: [{ id: "reject", name: "Skip", kind: "reject_once" }],
        questions: [
          {
            header: "",
            question: "Which layout?",
            multiSelect: false,
            options: [
              { label: "Table", description: "", preview: "| a | b |" },
              { label: "List", description: "", preview: null },
            ],
          },
        ],
        chosen: null,
      },
    ]);
    backend.answers = [];
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    const card = await screen.findByRole("form", { name: "Which layout?" });
    expect(within(card).queryByRole("tablist")).toBeNull();
    expect(within(card).queryByRole("tabpanel")).toBeNull();
    expect(within(card).queryByRole("button", { name: "Next" })).toBeNull();
    const table = within(card).getByRole("radio", { name: /^Table/ });
    const list = within(card).getByRole("radio", { name: /^List/ });
    fireEvent.focus(table);
    fireEvent.keyDown(table, { key: "2" });
    expect(list).toHaveProperty("checked", true);
    const shown = () => card.querySelector<HTMLElement>(`.${styles.questionPreviewActive}`)!;
    const caption = () => shown().querySelector(`.${styles.questionPreviewCaption}`)?.textContent;
    expect(card.querySelectorAll(`.${styles.questionPreviewActive}`)).toHaveLength(1);
    expect(caption()).toBe("List");
    expect(within(shown()).getByText("No preview")).toBeTruthy();
    expect(within(shown()).queryByText("| a | b |")).toBeNull();
    fireEvent.mouseEnter(table.closest("label")!.parentElement!);
    expect(caption()).toBe("Table");
    expect(within(shown()).getByText("| a | b |")).toBeTruthy();
    fireEvent.mouseLeave(table.closest("label")!.parentElement!);
    fireEvent.keyDown(table, { key: "3" });
    expect(caption()).toBe("Other");
    expect(within(shown()).queryByText("| a | b |")).toBeNull();
    fireEvent.keyDown(table, { key: "Escape" });
    await waitFor(() => expect(backend.answers).toEqual([["A", 10, "reject"]]));
  });
});

describe("a pending agent form", () => {
  const form = {
    type: "permission" as const,
    id: 12,
    title: "How should I refactor?",
    chosen: null,
    options: [{ id: "decline", name: "Decline", kind: "reject_once" }],
    form: {
      fields: [
        {
          name: "strategy",
          title: "Strategy",
          required: true,
          kind: "choice" as const,
          options: [
            { value: "safe", label: "Conservative", description: "Small steps" },
            { value: "bold", label: "Aggressive" },
          ],
        },
        { name: "count", title: "Files", kind: "integer" as const, min: 1, max: 5 },
        { name: "tests", title: "Run tests", kind: "boolean" as const },
      ],
    },
  };

  const open = async () => {
    backend.entries.set("A", [form]);
    backend.answers = [];
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    return screen.findByRole("form", { name: "How should I refactor?" });
  };

  it("sends the values once every required field is valid", async () => {
    const card = await open();
    const submit = within(card).getByRole("button", { name: "Submit" });
    expect(submit).toHaveProperty("disabled", true);
    fireEvent.click(within(card).getByRole("radio", { name: /^Aggressive/ }));
    expect(submit).toHaveProperty("disabled", false);
    const files = within(card).getByRole("spinbutton", { name: /^Files/ });
    fireEvent.change(files, { target: { value: "9" } });
    expect(submit).toHaveProperty("disabled", true);
    fireEvent.change(files, { target: { value: "3" } });
    fireEvent.click(within(card).getByRole("checkbox", { name: /^Run tests/ }));
    fireEvent.click(submit);
    await waitFor(() =>
      expect(backend.answers).toEqual([
        ["A", 12, JSON.stringify({ strategy: ["bold"], count: ["3"], tests: ["true"] })],
      ]),
    );
  });

  it("declines with Decline and cancels with Escape", async () => {
    const card = await open();
    fireEvent.click(within(card).getByRole("button", { name: "Decline" }));
    await waitFor(() => expect(backend.answers).toEqual([["A", 12, "decline"]]));
    backend.answers = [];
    fireEvent.keyDown(within(card).getByRole("radio", { name: /^Conservative/ }), { key: "Escape" });
    await waitFor(() => expect(backend.answers).toEqual([["A", 12, null]]));
  });
});

describe("a pending permission request above the composer", () => {
  const command = 'python3 -c \'from pathlib import Path\np = Path("note.txt")\np.write_text("one\\ntwo")\'';
  const options = [
    { id: "opaque-once", name: "Allow Once", kind: "allow_once" },
    {
      id: "opaque-policy",
      name: `Always Allow \`${command}\``,
      kind: "allow_always",
    },
    { id: "opaque-no", name: "Decline", kind: "reject_once" },
    { id: "opaque-stop", name: "Decline and Stop", kind: "reject_always" },
  ];

  it("shows the requested command while another read tool is pending, with one card and short buttons", async () => {
    backend.entries.set("A", [
      {
        type: "tool",
        id: "pending-read",
        title: "List .",
        kind: "search",
        status: "running",
        output: null,
        diffs: [],
        locations: [],
      },
      {
        type: "permission",
        id: 12,
        title: `Run ${command}`,
        command,
        options,
        chosen: null,
      },
    ]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    const card = await screen.findByRole("region", {
      name: "codex wants to run a command",
    });
    expect(screen.getAllByRole("region", { name: "codex wants to run a command" })).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(stream()).not.toContainElement(card);
    expect(card.closest(`.${styles.activityBar}`)).not.toBeNull();
    expect(card.querySelector("pre")?.textContent).toBe(command);
    const buttons = within(card).getAllByRole("button");
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "Allow Once",
      "Always Allow",
      "Decline",
      "Decline and Stop",
    ]);
    expect(buttons.every((b) => b.tabIndex === 0)).toBe(true);
    expect(buttons[1]?.textContent).toBe("Always Allow");
    expect(buttons[1]?.title).toBe(options[1]?.name);
  });

  it.each(options)(
    "sends the original $kind option id and records only denials in the conversation",
    async (option) => {
      const pending: AgentEntry = {
        type: "permission",
        id: 12,
        title: `Run ${command}`,
        command,
        options,
        chosen: null,
      };
      backend.answers = [];
      backend.entries.set("A", [pending]);
      useAgents.setState({ entries: new Map(backend.entries) });
      render(<SessionEditor input={input("A")} />);
      const card = await screen.findByRole("region", {
        name: "codex wants to run a command",
      });
      const button = within(card).getAllByRole("button")[options.indexOf(option)]!;
      button.focus();
      fireEvent.click(button);
      await waitFor(() => expect(backend.answers).toEqual([["A", 12, option.id]]));
      act(() =>
        useAgents.setState({
          entries: new Map(backend.entries).set("A", [{ ...pending, chosen: option.name }]),
        }),
      );
      expect(card).not.toBeInTheDocument();
      if (option.kind.startsWith("allow")) {
        expect(within(stream()).queryByRole("region", { name: "codex wants to run a command" })).toBeNull();
      } else {
        const record = within(stream()).getByRole("region", {
          name: "codex wants to run a command",
        });
        expect(record.querySelector("pre")).toBeNull();
        expect(within(record).queryByRole("button")).toBeNull();
        expect(record.textContent).toContain("python3 …");
        expect(record.textContent).not.toContain("write_text");
      }
      await waitFor(() => expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus());
    },
  );

  it("is answered with a number key when the focus isn't in a text field", async () => {
    const pending: AgentEntry = {
      type: "permission",
      id: 12,
      title: `Run ${command}`,
      command,
      options,
      chosen: null,
    };
    backend.answers = [];
    backend.entries.set("A", [pending]);
    useAgents.setState({ entries: new Map(backend.entries) });
    render(<SessionEditor input={input("A")} />);
    await screen.findByRole("region", { name: "codex wants to run a command" });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Message" }), {
      key: "1",
    });
    expect(backend.answers).toEqual([]);
    const elsewhere = document.body.appendChild(document.createElement("div"));
    fireEvent.keyDown(elsewhere, { key: "1" });
    fireEvent.keyDown(document.body, { key: "2" });
    elsewhere.remove();
    expect(backend.answers).toEqual([]);
    fireEvent.keyDown(stream(), { key: "3" });
    await waitFor(() => expect(backend.answers).toEqual([["A", 12, "opaque-no"]]));
  });

  it("is answered from its line too, and one without options can be cancelled", async () => {
    backend.entries.set("A", [
      {
        type: "permission",
        id: 3,
        title: "Run ls d:/project",
        command: "ls d:/project",
        options: [
          { id: "once", name: "Allow Once", kind: "allow_once" },
          { id: "reject", name: "Reject", kind: "reject_once" },
        ],
        chosen: null,
      },
    ]);
    backend.entries.set("B", [
      {
        type: "permission",
        id: 4,
        title: "The agent asks for permission",
        options: [],
        chosen: null,
      },
    ]);
    backend.answers = [];
    useAgents.setState({ entries: new Map(backend.entries) });
    const { unmount } = render(<SessionEditor input={input("A")} />);
    const line = await screen.findByRole("region", {
      name: "codex wants to run a command",
    });
    const answers = within(line.querySelector<HTMLElement>(`.${styles.permissionAnswers}`)!).getAllByRole("button");
    expect(answers.map((b) => b.textContent)).toEqual(["Allow Once", "Decline"]);
    fireEvent.click(answers[0]!);
    await waitFor(() => expect(backend.answers).toEqual([["A", 3, "once"]]));
    unmount();

    render(<SessionEditor input={input("B")} />);
    const card = await screen.findByRole("region", {
      name: "Allow tool call?",
    });
    fireEvent.click(within(card).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(backend.answers).toEqual([
        ["A", 3, "once"],
        ["B", 4, null],
      ]),
    );
  });
});

describe("conversation loading", () => {
  beforeEach(() => useAgents.setState({ entries: new Map() }));

  it("opens just the latest phone page and prepends an earlier page once", async () => {
    vi.spyOn(phoneRoute, "phoneServes").mockReturnValue(true);
    const history = backend.entries.get("A")!;
    const page = (start: number, entries: AgentEntry[]) => ({
      status: "ok" as const,
      data: { start, earlier: [], entries: gzipSync(JSON.stringify(entries)).toString("base64"), images: [] },
    });
    const older: AgentEntry[] = [{ type: "agent", text: "Earlier answer" }];
    const request = vi
      .mocked(commands.agentEntriesMobile)
      .mockResolvedValueOnce(page(1, history))
      .mockResolvedValueOnce(page(0, older));
    render(<SessionEditor input={input("A")} />);
    expect(await screen.findByText("Answer A")).toBeInTheDocument();
    expect(request).toHaveBeenCalledExactlyOnceWith("A", null, null, null);
    const answer = screen.getByText("Answer A");
    await act(async () => {
      await Promise.all([loadEarlierEntries("A", null), loadEarlierEntries("A", null)]);
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith("A", null, 1, null);
    expect(screen.getByText("Answer A")).toBe(answer);
    expect(useAgents.getState().entries.get("A")).toEqual([...older, ...history]);
    expect(await screen.findByText("Earlier answer")).toBeInTheDocument();
  });

  it("opens a remote conversation at its latest page, then reads the rest once", async () => {
    const session = { target: "host", root: "/srv", host: "host", commands: ["agent_entries_mobile"] };
    act(() => useRemote.setState({ session: session as unknown as RemoteSession }));
    onTestFinished(() => useRemote.setState({ session: null }));
    const history = backend.entries.get("A")!;
    const older: AgentEntry[] = [{ type: "agent", text: "Earlier answer" }];
    const page = (start: number, entries: AgentEntry[]) => ({
      status: "ok" as const,
      data: { start, earlier: [], entries: gzipSync(JSON.stringify(entries)).toString("base64"), images: [] },
    });
    let finish!: () => void;
    const rest = new Promise<void>((resolve) => (finish = resolve));
    const request = vi.mocked(commands.agentEntriesMobile).mockClear();
    request.mockResolvedValueOnce(page(1, history)).mockImplementationOnce(async () => {
      await rest;
      return page(0, older);
    });
    backend.fetched = [];
    render(<SessionEditor input={input("A")} />);
    const answer = await screen.findByText("Answer A");
    expect(screen.queryByText("Earlier answer")).toBeNull();
    await act(async () => finish());
    expect(await screen.findByText("Earlier answer")).toBeInTheDocument();
    expect(screen.getByText("Answer A")).toBe(answer);
    expect(useAgents.getState().entries.get("A")).toEqual([...older, ...history]);
    expect(request.mock.calls).toEqual([
      ["A", null, null, null],
      ["A", null, 1, 0],
    ]);
    expect(backend.fetched).toEqual([]);
  });

  it("chunks large remote history ranges and keeps loading when the host returns a shorter page", async () => {
    const session = { target: "host", root: "/srv", host: "host", commands: ["agent_entries_mobile"] };
    act(() => useRemote.setState({ session: session as unknown as RemoteSession }));
    onTestFinished(() => useRemote.setState({ session: null }));
    const makeEntries = (start: number, count: number): AgentEntry[] =>
      Array.from({ length: count }, (_, i) => ({ type: "agent", text: `Entry ${start + i}` }));
    const page = (start: number, entries: AgentEntry[]) => ({
      status: "ok" as const,
      data: { start, earlier: [], entries: gzipSync(JSON.stringify(entries)).toString("base64"), images: [] },
    });
    const tail = makeEntries(1100, 1);
    // Simulate both client range chunking (500 entries) and a server byte-budget trim (200 entries).
    const chunk1 = makeEntries(900, 200);
    const chunk2 = makeEntries(400, 500);
    const chunk3 = makeEntries(0, 400);
    const request = vi.mocked(commands.agentEntriesMobile).mockClear();
    request
      .mockResolvedValueOnce(page(1100, tail))
      .mockResolvedValueOnce(page(900, chunk1))
      .mockResolvedValueOnce(page(400, chunk2))
      .mockResolvedValueOnce(page(0, chunk3));
    render(<SessionEditor input={input("A")} />);
    expect(await screen.findByText("Entry 1100")).toBeInTheDocument();
    // Four pages, each rendered before the next is read: more than the default second on a busy machine.
    await waitFor(() => expect(useAgents.getState().entries.get("A")).toHaveLength(1101), { timeout: 10_000 });
    expect(request.mock.calls).toEqual([
      ["A", null, null, null],
      ["A", null, 1100, 600],
      ["A", null, 900, 400],
      ["A", null, 400, 0],
    ]);

    request.mockClear();
    request
      .mockResolvedValueOnce(page(600, makeEntries(600, 2)))
      .mockResolvedValueOnce(page(100, makeEntries(100, 500)))
      .mockResolvedValueOnce(page(0, makeEntries(0, 100)));
    const all = await readEntries("A", null);
    expect(all).toHaveLength(602);
    expect(request.mock.calls).toEqual([
      ["A", null, null, null],
      ["A", null, 600, 100],
      ["A", null, 100, 0],
    ]);
  }, 15_000);

  it("falls back to unpaged entries when a remote host lacks agent_entries_mobile", async () => {
    const session = { target: "host", root: "/srv", host: "host", commands: ["agent_entries_mobile", "agent_entries"] };
    act(() => useRemote.setState({ session: session as unknown as RemoteSession }));
    onTestFinished(() => useRemote.setState({ session: null }));
    vi.mocked(commands.agentEntriesMobile)
      .mockReset()
      .mockResolvedValueOnce({
        status: "error",
        error: {
          kind: "unavailable",
          message: "openidea-server 0.1.50: command agent_entries_mobile is not available remotely",
        },
      });
    backend.fetched = [];
    render(<SessionEditor input={input("A")} />);
    expect(await screen.findByText("Answer A")).toBeInTheDocument();
    expect(backend.fetched).toEqual(["A"]);
  });

  it("reads a page as the whole conversation from a paired host without agent_entries_mobile", async () => {
    act(() => usePairedHost.setState({ host: true, commands: ["agent_entries"] }, true));
    onTestFinished(() => usePairedHost.setState(null, true));
    // The phone turns a command its host doesn't list away without sending it.
    vi.mocked(commands.agentEntriesMobile)
      .mockReset()
      .mockResolvedValue({
        status: "error",
        error: { kind: "unavailable", message: "agent_entries_mobile is not available on the phone" },
      });
    backend.fetched = [];
    const page = await readEntriesPage("A", null, null, null);
    expect(page.start).toBe(0);
    expect(page.entries).not.toHaveLength(0);
    expect(backend.fetched).toEqual(["A"]);
  });

  it("waits to load a kept-alive tab's conversation until the tab is shown", async () => {
    backend.fetched = [];
    const session = (shown: boolean) => (
      <EditorShownProvider value={shown}>
        <SessionEditor input={input("A")} />
      </EditorShownProvider>
    );
    const { rerender } = render(session(false));
    await act(async () => {});
    expect(backend.fetched).toEqual([]);
    rerender(session(true));
    expect(await screen.findByText("Answer A")).toBeInTheDocument();
    expect(backend.fetched).toEqual(["A"]);
  });

  it("reads the images a long conversation leaves out when they are needed", async () => {
    const image = { data: "", mimeType: "image/png", name: "shot.png" };
    const entries: AgentEntry[] = [
      { type: "agent", text: "Earlier answer" },
      { type: "user", text: "Look", attachments: [], images: [image] },
    ];
    const ref = { entry: 1, index: 0, hash: "h1", width: 960, height: 480 };
    const conversation: typeof commands.agentConversation = async () => ({
      status: "ok",
      data: { entries, images: [ref] },
    });
    vi.spyOn(commands as { agentConversation: unknown }, "agentConversation", "get").mockReturnValue(conversation);
    const read = vi.mocked(commands.agentEntryImage).mockResolvedValue({ status: "ok", data: "cG5n" });
    const loaded = await readEntries("A", null);
    expect(read).not.toHaveBeenCalled();
    const [, prompt] = loaded;
    expect(prompt?.type === "user" && (await originalImages(prompt.images!))).toEqual([{ ...image, data: "cG5n" }]);
    expect(read).toHaveBeenCalledExactlyOnceWith("A", null, ref, false);
  });

  it.each(["Remote host disconnected", ""])(
    "shows load errors (%s) in the conversation and retries the same task",
    async (reason) => {
      backend.entryError = reason;
      render(<SessionEditor input={input("A")} />);
      expect(
        await screen.findByText(`Couldn't load the conversation: ${reason || "Unknown error"}`),
      ).toBeInTheDocument();
      expect(within(stream()).queryByRole("status", { name: "Loading" })).toBeNull();
      backend.entryError = null;
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(await screen.findByText("Answer A")).toBeInTheDocument();
      expect(screen.queryByText(/Couldn't load the conversation/)).toBeNull();
    },
  );

  it("shows an empty state when no history was saved", async () => {
    backend.entries.set("A", []);
    render(<SessionEditor input={input("A")} />);
    expect(await screen.findByText("No conversation history")).toBeInTheDocument();
    expect(within(stream()).queryByRole("status", { name: "Loading" })).toBeNull();
  });

  it("bounds a request that never answers, then permits retry without applying its late result", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    backend.entryWait = new Promise<void>((resolve) => {
      finish = resolve;
    });
    render(<SessionEditor input={input("A")} />);
    expect(within(stream()).getByRole("status", { name: "Loading" })).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(35_000));
    expect(
      screen.getByText("Couldn't load the conversation: Loading the conversation timed out. Try again."),
    ).toBeInTheDocument();
    expect(within(stream()).queryByRole("status", { name: "Loading" })).toBeNull();
    backend.entryWait = null;
    backend.entries.set("A", [{ type: "agent", text: "Retried history" }]);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await act(async () => {});
    expect(screen.getByText("Retried history")).toBeInTheDocument();
    backend.entries.set("A", [{ type: "agent", text: "Stale history" }]);
    await act(async () => finish());
    expect(screen.queryByText("Stale history")).toBeNull();
  });

  it("keeps subagent failures separate and retries that subagent", async () => {
    useAgents.setState({
      entries: new Map([["A", backend.entries.get("A")!]]),
    });
    backend.entryError = "No such subagent";
    render(<SessionEditor input={childInput("A", "child")} />);
    expect(await screen.findByText("Couldn't load the conversation: No such subagent")).toBeInTheDocument();
    backend.entryError = null;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Child answer")).toBeInTheDocument();
  });

  it("reads a restored tab's conversation once the project's agents are connected", async () => {
    // The tab is restored with the project while connecting is still under way.
    backend.fetched = [];
    act(() => disconnect());
    render(<SessionEditor input={input("A")} />);
    await act(async () => {});
    // Connecting finishes and starts from empty caches, as connect() does.
    act(() =>
      useAgents.setState({
        loaded: true,
        tasks: new Map([task("A")].map((t) => [t.id, t])),
        entries: new Map(),
        entryLoads: new Map(),
      }),
    );
    expect(await screen.findByText("Answer A")).toBeInTheDocument();
    expect(backend.fetched.filter((k) => k === "A")).toHaveLength(1);
  });

  it("does not apply entries after disconnecting the project", async () => {
    let finish!: () => void;
    backend.entryWait = new Promise<void>((resolve) => {
      finish = resolve;
    });
    render(<SessionEditor input={input("A")} />);
    act(() => disconnect());
    await act(async () => finish());
    expect(useAgents.getState().entries.size).toBe(0);
  });
});

describe("session state across tasks and hosts", () => {
  it("updates input focus availability while the task changes status without losing its draft caret", async () => {
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");
    const message = screen.getByRole("textbox", { name: "Message" });
    typeIn(message, "Draft to keep", 3);
    const conversation = stream();
    act(() => conversation.focus());
    act(() =>
      useAgents.setState((s) => ({
        tasks: new Map(s.tasks).set("A", { ...s.tasks.get("A")!, status: "archived" }),
      })),
    );
    act(() => focusedSession()?.focusInput?.());
    expect(conversation).toHaveFocus();
    act(() =>
      useAgents.setState((s) => ({
        tasks: new Map(s.tasks).set("A", { ...s.tasks.get("A")!, status: "running" }),
      })),
    );
    act(() => focusedSession()?.focusInput?.());
    await waitFor(() => expect(message).toHaveFocus());
    expect(textOf(message)).toBe("Draft to keep");
    expect(caretOf(message)).toBe(3);
  });

  it("leaves a task unread while its kept-alive tab is hidden, and reads it once shown", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    useAgents.setState({ unread: new Set(["A"]) });
    const session = (shown: boolean) => (
      <EditorShownProvider value={shown}>
        <SessionEditor input={input("A")} />
      </EditorShownProvider>
    );
    const { rerender } = render(session(false));
    expect(useAgents.getState().unread.has("A")).toBe(true);
    rerender(session(true));
    expect(useAgents.getState().unread.has("A")).toBe(false);
  });

  it("fetches a conversation once and shows it again from the store when its tab reopens", async () => {
    const entries = new Map(useAgents.getState().entries);
    entries.delete("A");
    useAgents.setState({ entries });
    backend.fetched = [];
    const first = render(<SessionEditor input={input("A")} />);
    expect(await screen.findByText("Answer A")).toBeInTheDocument();
    first.unmount();
    render(<SessionEditor input={input("A")} />);
    expect(screen.getByText("Answer A")).toBeInTheDocument();
    await act(async () => {});
    expect(backend.fetched).toEqual(["A"]);
  });

  it("keeps a short tail on phones and loads earlier replies when scrolling up", async () => {
    const initial = useFormFactor.getState();
    useFormFactor.setState({ formFactor: "phone", touch: true });
    onTestFinished(() => act(() => useFormFactor.setState(initial)));
    const entries = Array.from({ length: 150 }, (_, i): AgentEntry => ({ type: "agent", text: `Reply ${i}` }));
    useAgents.setState({ entries: new Map(useAgents.getState().entries).set("A", entries) });
    render(<SessionEditor input={input("A")} />);
    await act(async () => {});
    const el = stream();
    expect(screen.getByText("Reply 149")).toBeInTheDocument();
    expect(el.children.length).toBeLessThanOrEqual(40);
    const painted = el.children.length;
    Object.defineProperties(el, { scrollHeight: { value: 2000 }, clientHeight: { value: 400 } });
    el.scrollTop = 300;
    fireEvent.wheel(el, { deltaY: -100 });
    el.scrollTop = 10;
    fireEvent.scroll(el);
    await waitFor(() => expect(el.children.length).toBeGreaterThan(painted));
  });

  it("opens a long conversation at its end and renders the earlier entries after it", async () => {
    const entries = Array.from({ length: 150 }, (_, i): AgentEntry => ({ type: "agent", text: `Reply ${i}` }));
    useAgents.setState({
      entries: new Map(useAgents.getState().entries).set("A", entries),
    });
    render(<SessionEditor input={input("A")} />);
    expect(screen.getByText("Reply 149")).toBeInTheDocument();
    expect(await screen.findByText("Reply 0")).toBeInTheDocument();
    expect(stream().children).toHaveLength(150);
  });

  it("returns to the task conversation when the docked task changes after opening a subagent", async () => {
    const dispose = registerActions(taskActions);
    try {
      useAgents.setState({ docked: "A", sessionLocation: "toolWindow" });
      render(<AgentsView />);
      fireEvent.click(screen.getByRole("button", { name: /Explore task A/ }));
      expect(await screen.findByText("Child answer")).toBeInTheDocument();
      expect(screen.queryByRole("textbox", { name: "Message" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
      fireEvent.click(within(screen.getByRole("tree", { name: "Agent tasks" })).getByText("B"));
      expect(await screen.findByText("Answer B")).toBeInTheDocument();
      expect(screen.getByRole("textbox", { name: "Message" })).toBeInTheDocument();
      expect(screen.queryByText("Child answer")).not.toBeInTheDocument();
      expect(
        screen.queryByText("Subagents take their instructions from the agent that started them."),
      ).not.toBeInTheDocument();
      expect(document.querySelector(`.${styles.subagentBar}`)).toBeNull();
    } finally {
      dispose();
    }
  });

  it("opens a docked task's changes in the editor, keeping the conversation and its draft", async () => {
    backend.changes = [
      {
        path: "/project/very-long-file-name.ts",
        relPath: "very-long-file-name.ts",
        kind: "modified",
        added: 8,
        removed: 2,
        oldPath: null,
        repo: null,
      },
    ];
    useAgents.setState({ docked: "A", sessionLocation: "toolWindow" });
    render(<AgentsView />);
    await screen.findByText("Answer A");
    const message = screen.getByRole("textbox", { name: "Message" });
    typeIn(message, "Draft to keep");
    editors.openInput.mockClear();
    // Clicking the changed files chip toggles the inline drawer; clicking Review opens the Changes tab.
    fireEvent.click(await screen.findByRole("button", { name: /1 changed file/ }));
    expect(screen.getByText("very-long-file-name.ts")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(editors.openInput).toHaveBeenCalledWith(
      { kind: CHANGES_KIND, key: changesKey("A"), data: { task: "A" } },
      { focus: true },
    );
    expect(screen.getByText("Answer A")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Message" })).toBe(message);
    expect(textOf(message)).toBe("Draft to keep");
  });

  it("rolls back or accepts all of a task's changed files from the activity strip (#11595)", async () => {
    const change = (name: string) => ({
      path: `/project/${name}`,
      relPath: name,
      kind: "modified" as const,
      added: 1,
      removed: 0,
      oldPath: null,
      repo: null,
    });
    backend.changes = [change("a.ts"), change("b.ts")];
    const rollback = vi.spyOn(ChangesTabMod, "rollbackTaskFile").mockResolvedValue(true);
    const accept = vi.spyOn(ChangesTabMod, "acceptTaskFile").mockResolvedValue(true);
    try {
      useAgents.setState({ docked: "A", sessionLocation: "toolWindow" });
      render(<AgentsView />);
      await screen.findByText("Answer A");
      fireEvent.click(await screen.findByRole("button", { name: "Rollback All Changes…" }));
      expect(rollback).toHaveBeenCalledWith(expect.objectContaining({ id: "A" }), ["a.ts", "b.ts"]);
      // Accepting copies a worktree's changes into the checkout: a local task has nothing to accept.
      expect(screen.queryByRole("button", { name: "Accept All Changes…" })).toBeNull();
      act(() =>
        useAgents.setState({
          tasks: new Map(useAgents.getState().tasks).set("A", {
            ...useAgents.getState().tasks.get("A")!,
            isolation: "worktree",
          }),
        }),
      );
      fireEvent.click(await screen.findByRole("button", { name: "Accept All Changes…" }));
      expect(accept).toHaveBeenCalledWith(expect.objectContaining({ id: "A" }), ["a.ts", "b.ts"]);
    } finally {
      rollback.mockRestore();
      accept.mockRestore();
    }
  });

  it.each([false, true])("retains scrolling and follow-output (%s) when moving in both directions", async (stick) => {
    // Give jsdom measurable scroll geometry; each host has a different viewport.
    let viewport = 400;
    let height = 2000;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => height);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => viewport);
    const tops = new WeakMap<HTMLElement, number>();
    Object.defineProperty(HTMLElement.prototype, "scrollTop", {
      configurable: true,
      get(this: HTMLElement) {
        return tops.get(this) ?? 0;
      },
      set(this: HTMLElement, top: number) {
        tops.set(this, Math.max(0, Math.min(top, height - viewport)));
      },
    });
    const view = render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");
    fireEvent.wheel(stream());
    stream().scrollTop = stick ? height - viewport : 230;
    fireEvent.scroll(stream());
    expect(useAgents.getState().scrollPositions.get("A")).toEqual({
      top: stick ? 1600 : 230,
      stick,
    });
    view.unmount();
    viewport = 150;
    useAgents.setState({ docked: "A", sessionLocation: "toolWindow" });
    const dock = render(<AgentsView />);
    await screen.findByText("Answer A");
    expect(stream().scrollTop).toBe(stick ? height - viewport : 230);
    height = 2400;
    act(() =>
      useAgents.setState({
        entries: new Map(backend.entries).set("A", [
          ...backend.entries.get("A")!,
          { type: "agent", text: "More output" },
        ]),
      }),
    );
    expect(stream().scrollTop).toBe(stick ? height - viewport : 230);
    dock.unmount();
    viewport = 400;
    useAgents.setState({ docked: null });
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");
    expect(stream().scrollTop).toBe(stick ? height - viewport : 230);
  });

  it("keeps task and subagent scroll positions separate", async () => {
    useAgents.getState().scrollPositions.set("A", { top: 120, stick: false });
    useAgents.getState().scrollPositions.set("A/child", { top: 70, stick: false });
    useAgents.getState().scrollPositions.set("B", { top: 340, stick: false });
    const view = render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");
    expect(stream().scrollTop).toBe(120);
    view.unmount();
    const child = render(<SessionEditor input={childInput("A", "child")} />);
    await screen.findByText("Child answer");
    expect(stream().scrollTop).toBe(70);
    child.unmount();
    const other = render(<SessionEditor input={input("B")} />);
    await screen.findByText("Answer B");
    expect(stream().scrollTop).toBe(340);
    other.unmount();
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");
    expect(stream().scrollTop).toBe(120);
  });

  it("restores after entries load and clears positions on project disconnect", async () => {
    useAgents.getState().scrollPositions.set("A", { top: 230, stick: false });
    useAgents.setState({ entries: new Map() });
    render(<SessionEditor input={input("A")} />);
    await waitFor(() => expect(screen.getByText("Answer A")).toBeInTheDocument());
    expect(stream().scrollTop).toBe(230);
    act(() => disconnect());
    expect(useAgents.getState().scrollPositions.size).toBe(0);
  });

  it("bounds retained entries for closed tabs (including busy and subagent entries) and refreshes MRU order", () => {
    const entries = new Map<string, AgentEntry[]>();
    const entryLoads = new Map<string, { error: string | null }>();
    const changes = new Map<string, AgentChange[]>();
    const scrollPositions = new Map<string, { top: number; stick: boolean }>();
    const tasks = new Map<string, AgentTask>();
    const baseTask = useAgents.getState().tasks.get("A")!;
    for (let i = 1; i <= 7; i++) {
      const id = `T${i}`;
      tasks.set(id, { ...baseTask, id, title: id, status: i === 2 ? "running" : "ready" });
      entries.set(id, [{ type: "agent", text: `Reply ${id}` }]);
      entries.set(`${id}/sub`, [{ type: "agent", text: `Sub ${id}` }]);
      entryLoads.set(id, { error: "err" });
      changes.set(id, [
        { path: "a.ts", relPath: "a.ts", oldPath: null, repo: null, kind: "modified", added: 1, removed: 0 },
      ]);
      scrollPositions.set(id, { top: 10, stick: false });
    }
    entries.set("gone", [{ type: "agent", text: "Deleted reply" }]);
    useAgents.setState({ tasks, entries, entryLoads, changes, scrollPositions });
    for (let i = 1; i <= 5; i++) releaseClosedTaskCache(`T${i}`);
    // A deleted task's tab closing drops its data without taking one of the cached slots.
    releaseClosedTaskCache("gone");
    expect(useAgents.getState().entries.has("gone")).toBe(false);
    expect(useAgents.getState().entries.has("T1")).toBe(true);
    // Re-closing T1 refreshes it so T2 (even though running) becomes the oldest and is evicted next.
    releaseClosedTaskCache("T1");
    releaseClosedTaskCache("T6");
    releaseClosedTaskCache("T7");
    const state = useAgents.getState();
    expect(state.entries.has("T1")).toBe(true);
    expect(state.entries.has("T2")).toBe(false);
    expect(state.entries.has("T2/sub")).toBe(false);
    expect(state.entryLoads.has("T2")).toBe(false);
    expect(state.changes.has("T2")).toBe(false);
    expect(state.scrollPositions.has("T2")).toBe(false);
    expect(state.entries.has("T3")).toBe(false);
    expect(state.entries.has("T7")).toBe(true);
  });

  it("loads an archived task's conversation and changes again when it reopens after its cache was dropped", async () => {
    backend.changes = [
      {
        path: "/project/kept-change.ts",
        relPath: "kept-change.ts",
        kind: "modified",
        added: 1,
        removed: 0,
        oldPath: null,
        repo: null,
      },
    ];
    useAgents.setState((s) => ({
      tasks: new Map(s.tasks).set("A", { ...s.tasks.get("A")!, status: "archived" }),
    }));
    releaseClosedTaskCache("A");
    expect(useAgents.getState().entries.has("A")).toBe(false);
    backend.fetched = [];
    render(<SessionEditor input={input("A")} />);
    expect(await screen.findByText("Answer A")).toBeInTheDocument();
    renderChanges("A");
    expect(await within(await changedFiles()).findByText("kept-change.ts")).toBeInTheDocument();
    expect(backend.fetched).toEqual(["A"]);
  });
});

describe("meters in the task header", () => {
  afterEach(() => {
    useProject.setState({ settings: null });
    useAgents.setState({ limits: new Map(), limitInfo: new Map(), composers: new Map() });
  });

  it("refreshes only the current provider's stale report when Session Info opens", async () => {
    const { commands } = await import("@/platform/ipc");
    const expired = [{ window: "five_hour", usedPercent: 100, resetsMs: Date.now() - 5000 }];
    useAgents.setState({
      tasks: new Map([["A", { ...task("A"), usage: { used: 24000, size: 200000, cost: null } }]]),
      limits: new Map([
        ["codex", expired],
        ["claude", expired],
      ]),
      limitInfo: new Map([
        ["codex", { plan: "pro", updated: Date.now() }],
        ["claude", { plan: "max", updated: 1 }],
      ]),
    });
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");
    const trigger = screen.getByRole("button", { name: /^Context window/ });
    expect(trigger).not.toHaveAccessibleName(/100%/);
    expect(commands.agentRefreshUsageLimits).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    const dialog = within(await screen.findByRole("dialog", { name: "Session Info" }));
    expect(dialog.getByText("pro")).toBeVisible();
    expect(dialog.queryByText("max")).toBeNull();
    expect(dialog.getByText("Refresh required")).toBeVisible();
    expect(commands.agentRefreshUsageLimits).toHaveBeenCalledExactlyOnceWith("A");
  });

  it("says the usage limits are unavailable when they can't be read, next to the context usage", async () => {
    const { commands } = await import("@/platform/ipc");
    let fail!: (reason: Error) => void;
    vi.mocked(commands.agentRefreshUsageLimits).mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    const t = task("A");
    const reopened: AgentTask = {
      ...t,
      usage: { used: 24_000, size: 200_000, cost: null },
      capabilities: { ...t.capabilities!, usageLimits: true },
    };
    useAgents.setState({ tasks: new Map([["A", reopened]]) });
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");
    fireEvent.click(screen.getByRole("button", { name: /^Context window/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "Session Info" }));
    expect(dialog.getByText("Usage limits")).toBeVisible();
    expect(dialog.getByText("Loading…")).toBeVisible();
    await act(async () => fail(new Error("no connected agent")));
    expect(dialog.getByText("Usage limits")).toBeVisible();
    expect(dialog.getByText("Unavailable")).toBeVisible();
  });

  it("reads a new model on demand without displaying the previous model's limits", async () => {
    const { commands } = await import("@/platform/ipc");
    const { limitKey } = await import("./storeState");
    vi.mocked(commands.agentRefreshUsageLimits).mockClear();
    const t = task("A");
    const active: AgentTask = { ...t, model: "current", capabilities: { ...t.capabilities!, usageLimits: true } };
    const value = [{ window: "Gemini · five_hour", usedPercent: 89, resetsMs: null }];
    useAgents.setState({
      tasks: new Map([["A", active]]),
      limits: new Map([[limitKey(t.provider, t.id, "old"), value]]),
    });
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");
    expect(commands.agentRefreshUsageLimits).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Session Info" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Session Info" }));
    expect(dialog.queryByText("89%")).toBeNull();
    expect(commands.agentRefreshUsageLimits).toHaveBeenCalledExactlyOnceWith("A");
    act(() => useAgents.setState({ limits: new Map([[limitKey(t.provider, t.id, active.model), value]]) }));
    expect(dialog.getByText("Gemini · 5-hour limit")).toBeVisible();
    expect(commands.agentRefreshUsageLimits).toHaveBeenCalledTimes(1);
  });

  it("offers an agent switch while limited and follows the next recipient's quota", async () => {
    const resetsMs = Date.now() + 3_600_000;
    const limited: AgentTask = { ...task("A"), status: "limited", resetsMs };
    useAgents.setState({
      providers: [claudeProvider, { ...claudeProvider, id: "codex", name: "Codex" }],
      tasks: new Map([["A", limited]]),
      limits: new Map([
        ["codex", [{ window: "five_hour", usedPercent: 100, resetsMs }]],
        ["claude", [{ window: "seven_day", usedPercent: 85, resetsMs: null }]],
      ]),
    });
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");
    expect(screen.getByText(/Codex usage limit reached/)).toHaveTextContent("Resets in 1h 00m");
    expect(screen.getByRole("button", { name: "Switch agent" })).toBeVisible();
    act(() => updateComposer("A", { targetProvider: "claude" }));
    expect(screen.queryByText(/Codex usage limit reached/)).toBeNull();
    const trigger = screen.getByRole("button", {
      name: /Weekly limit: 85% used/,
    });
    expect(trigger).not.toHaveTextContent("85%");
    expect(trigger).not.toHaveAccessibleName(/5-hour limit/);
  });

  it("shows the current account above the limits when the agent reports one", async () => {
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentAccount).mockResolvedValueOnce({ status: "ok", data: "dev@example.com" });
    const reported: AgentTask = { ...task("A"), usage: { used: 1000, size: 10_000, cost: null } };
    useAgents.setState({
      tasks: new Map([["A", reported]]),
      limits: new Map([[reported.provider, [{ window: "five_hour", usedPercent: 20, resetsMs: null }]]]),
    });
    render(<SessionEditor input={input("A")} />);
    const meter = await screen.findByRole("button", { name: /^Context window/ });
    expect(commands.agentAccount).not.toHaveBeenCalled();
    fireEvent.click(meter);
    const dialog = await screen.findByRole("dialog", { name: "Session Info" });
    const account = await within(dialog).findByText("dev@example.com");
    const limits = within(dialog).getByText("Usage limits");
    expect(account.compareDocumentPosition(limits) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
  });

  it("queries the active task only when Session Info is opened and renders System and User Context breakdown", async () => {
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentContextUsage).mockResolvedValueOnce({
      status: "ok",
      data: {
        model: "gemini-4-carbon",
        totalTokens: 405_200,
        maxTokens: 1_000_000,
        reservedTokens: 64_000,
        isAutoCompactEnabled: true,
        autoCompactThreshold: 800_000,
        categories: [
          { name: "System prompt", tokens: 20_000, kind: "used", group: "System" },
          { name: "Tool Definitions", tokens: 203_000, kind: "used", group: "System" },
          { name: "Tool Results", tokens: 69_000, kind: "used", group: "User Context" },
          { name: "Messages", tokens: 113_200, kind: "used", group: "User Context" },
          { name: "Free space", tokens: 530_800, kind: "free", group: null },
        ],
      },
    });
    const reported: AgentTask = {
      ...task("A"),
      capabilities: { contextUsage: true },
      commands: [{ name: "compact", description: "Compact", source: "command", hint: null }],
      usage: { used: 405_200, size: 1_000_000, cost: null },
    };
    useAgents.setState({ tasks: new Map([["A", reported]]) });
    render(<SessionEditor input={input("A")} />);
    const meter = await screen.findByRole("button", { name: /^Context window/ });
    expect(commands.agentContextUsage).not.toHaveBeenCalled();
    fireEvent.click(meter);
    const dialog = await screen.findByRole("dialog", { name: "Session Info" });
    expect(commands.agentContextUsage).toHaveBeenCalledWith("A");
    expect(await within(dialog).findByText("System prompt")).toBeInTheDocument();
    expect(within(dialog).getByText("2.0%")).toBeInTheDocument();
    expect(within(dialog).getByText("Tool Definitions")).toBeInTheDocument();
    expect(within(dialog).getByText("20.3%")).toBeInTheDocument();
    expect(within(dialog).getByText("Tool Results")).toBeInTheDocument();
    expect(within(dialog).getByText("6.9%")).toBeInTheDocument();
    expect(within(dialog).getByText("Messages")).toBeInTheDocument();
    expect(within(dialog).getByText("11.3%")).toBeInTheDocument();
    expect(within(dialog).getByText("Reserved for response")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Compact Conversation" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Session Info" })).toBeNull();
  });

  it("omits Claude Code's plain Free space category from User Context and maps Autocompact buffer to Reserved for response", async () => {
    const { commands } = await import("@/platform/ipc");
    vi.mocked(commands.agentContextUsage).mockResolvedValueOnce({
      status: "ok",
      data: {
        model: "claude-opus-4-6",
        totalTokens: 84_000,
        maxTokens: 200_000,
        isAutoCompactEnabled: true,
        autoCompactThreshold: 167_000,
        categories: [
          { name: "System prompt", tokens: 3_100, kind: null },
          { name: "System tools", tokens: 18_400, kind: null },
          { name: "Messages", tokens: 62_500, kind: null },
          { name: "Autocompact buffer", tokens: 33_000, kind: null },
          { name: "Free space", tokens: 83_000, kind: null },
        ],
      },
    });
    const reported: AgentTask = {
      ...task("A"),
      provider: "claude",
      capabilities: { contextUsage: true },
      usage: { used: 84_000, size: 200_000, cost: null },
    };
    useAgents.setState({ tasks: new Map([["A", reported]]) });
    render(<SessionEditor input={input("A")} />);
    fireEvent.click(await screen.findByRole("button", { name: /^Context window/ }));
    const dialog = await screen.findByRole("dialog", { name: "Session Info" });
    expect(await within(dialog).findByText("System tools")).toBeInTheDocument();
    expect(within(dialog).getByText("Messages")).toBeInTheDocument();
    expect(within(dialog).getByText("Reserved for response")).toBeInTheDocument();
    expect(within(dialog).queryByText("Free space")).toBeNull();
  });

  it("shows only the context ring inline and moves limits, turn tokens, and cost into the Session Info popover", async () => {
    const reported: AgentTask = {
      ...task("A"),
      usage: {
        used: 24_000,
        size: 200_000,
        cost: { amount: 0.42, currency: "USD" },
      },
      stats: { tokens: { input: 12_000, cached: 4_000, output: 500 }, compressions: 0 },
    };
    const limits = [
      { window: "five_hour", usedPercent: 19, resetsMs: null },
      { window: "seven_day", usedPercent: 9.4, resetsMs: null },
    ];
    useAgents.setState({
      tasks: new Map([["A", reported]]),
      limits: new Map([["codex", limits]]),
    });
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");
    const usage = screen.getByRole("button", { name: /^Context window/ });
    // Only the context ring and percent appear inline; limits, turn tokens, and cost live in the popover.
    expect(usage).toHaveTextContent("12%");
    expect(usage).toHaveAccessibleName(/24k\/200k \(12%\)/);
    expect(usage.querySelector(`.${styles.usageRingArc}`)).toHaveAttribute("data-percent", "12");
    expect(screen.queryByText("5h 19%")).toBeNull();
    expect(screen.queryByText("7d 9%")).toBeNull();
    expect(screen.queryByText("$0.42")).toBeNull();

    fireEvent.click(usage);
    const dialog = await screen.findByRole("dialog", { name: "Session Info" });
    expect(within(dialog).getByText("5-hour limit")).toBeInTheDocument();
    expect(within(dialog).getByText("Weekly limit")).toBeInTheDocument();
    expect(within(dialog).getByText("in 12k · cached 4k · out 500")).toBeInTheDocument();
    expect(within(dialog).queryByText("$0.42")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });

    act(() =>
      useProject.setState({
        settings: {
          agents: {
            showContextUsage: false,
            showUsageLimits: false,
            showCost: true,
          },
        },
      }),
    );
    const infoButton = screen.getByRole("button", { name: "Session Info" });
    fireEvent.click(infoButton);
    const costOnly = await screen.findByRole("dialog", { name: "Session Info" });
    expect(within(costOnly).getByText("$0.42")).toBeInTheDocument();
    expect(within(costOnly).queryByText("5-hour limit")).toBeNull();
    expect(within(costOnly).queryByText("Context Window")).toBeNull();
  });

  it("keeps a single neutral context meter and puts quota warnings in the tooltip and Session Info", async () => {
    const reported: AgentTask = {
      ...task("A"),
      usage: { used: 84_000, size: 200_000, cost: null },
    };
    const limits = [
      { window: "five_hour", usedPercent: 92, resetsMs: Date.now() + 2 * 3_600_000 },
      { window: "seven_day", usedPercent: 40, resetsMs: null },
    ];
    useAgents.setState({
      tasks: new Map([["A", reported]]),
      limits: new Map([["codex", limits]]),
    });
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");

    const trigger = screen.getByRole("button", { name: /^Context window/ });
    expect(trigger).not.toHaveAttribute("data-tone");
    expect(trigger).toHaveAccessibleName(/5-hour limit: 92% used/);
    expect(trigger).not.toHaveAccessibleName(/Weekly limit/);
    expect(trigger).toHaveTextContent(/^42%$/);

    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "Session Info" });
    const fiveHourRow = within(dialog).getByText("5-hour limit").closest("[data-tone]");
    expect(fiveHourRow).toHaveAttribute("data-tone", "warning");
    expect(within(dialog).getByText("Weekly limit")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Session Info" })).toBeNull();
  });

  it("colors the context meter and danger usage-limit rows at their own thresholds", async () => {
    const reported: AgentTask = {
      ...task("A"),
      usage: { used: 164_000, size: 200_000, cost: null },
    };
    const limits = [
      { window: "five_hour", usedPercent: 82, resetsMs: Date.now() + 2 * 3_600_000 },
      { window: "seven_day", usedPercent: 95, resetsMs: null },
    ];
    useAgents.setState({
      tasks: new Map([["A", reported]]),
      limits: new Map([["codex", limits]]),
    });
    render(<SessionEditor input={input("A")} />);
    await screen.findByText("Answer A");

    const trigger = screen.getByRole("button", { name: /^Context window/ });
    expect(trigger).toHaveAttribute("data-tone", "warning");
    expect(trigger).toHaveTextContent(/^82%$/);
    expect(trigger).toHaveAccessibleName(/5-hour limit: 82% used.*Weekly limit: 95% used/);

    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "Session Info" });
    const fiveHourRow = within(dialog).getByText("5-hour limit").closest("[data-tone]");
    const sevenDayRow = within(dialog).getByText("Weekly limit").closest("[data-tone]");
    expect(fiveHourRow).toHaveAttribute("data-tone", "warning");
    expect(sevenDayRow).toHaveAttribute("data-tone", "danger");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Session Info" })).toBeNull();
  });

  it("applies settings.agents.conversationWidth to the session and remeasures off-screen rows", async () => {
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    const flushFrames = () => {
      for (let pass = 0; pass < 2; pass++) {
        for (const cb of frames.splice(0)) cb(performance.now());
      }
    };
    try {
      const { container } = render(<SessionEditor input={input("A")} />);
      await screen.findByText("Answer A");
      const root = container.querySelector(`.${styles.session}`)!;
      const row = container.querySelector(`.${styles.conversationRow}`)!;
      act(flushFrames);
      expect(root).not.toHaveClass(styles.wideWidth!, styles.fitWidth!);
      expect(row).toHaveAttribute("data-measured");
      for (const conversationWidth of ["wide", "full", "normal"]) {
        act(() => useProject.setState({ settings: { agents: { conversationWidth } } as never }));
        expect(root.classList.contains(styles.wideWidth!)).toBe(conversationWidth === "wide");
        expect(root.classList.contains(styles.fitWidth!)).toBe(conversationWidth === "full");
        // Cleared synchronously before paint so content-visibility doesn't keep the previous intrinsic height.
        expect(row).not.toHaveAttribute("data-measured");
        act(flushFrames);
        expect(row).toHaveAttribute("data-measured");
      }
    } finally {
      raf.mockRestore();
    }
  });

  it("toggles discrete narrow-width attributes on the session root when resized across breakpoints", async () => {
    const observers: { callback: ResizeObserverCallback; targets: Set<Element> }[] = [];
    class FakeResizeObserver {
      targets = new Set<Element>();
      constructor(callback: ResizeObserverCallback) {
        observers.push({ callback, targets: this.targets });
      }
      observe(target: Element) {
        this.targets.add(target);
      }
      unobserve(target: Element) {
        this.targets.delete(target);
      }
      disconnect() {
        this.targets.clear();
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    try {
      const { container } = render(<SessionEditor input={input("A")} />);
      await screen.findByText("Answer A");
      const root = container.querySelector<HTMLElement>(`.${styles.session}`)!;
      const observer = observers.find((o) => o.targets.has(root))!;
      expect(observer).toBeDefined();
      const resizeTo = (width: number) =>
        act(() =>
          observer.callback(
            [
              {
                target: root,
                contentBoxSize: [{ inlineSize: width, blockSize: 600 }],
              } as unknown as ResizeObserverEntry,
            ],
            {} as ResizeObserver,
          ),
        );

      resizeTo(900);
      expect(root).not.toHaveAttribute("data-narrow-640");
      expect(root).not.toHaveAttribute("data-narrow-580");
      expect(root).not.toHaveAttribute("data-narrow-560");
      expect(root).not.toHaveAttribute("data-narrow-420");

      resizeTo(600);
      expect(root).toHaveAttribute("data-narrow-640");
      expect(root).not.toHaveAttribute("data-narrow-580");

      resizeTo(500);
      expect(root).toHaveAttribute("data-narrow-640");
      expect(root).toHaveAttribute("data-narrow-580");
      expect(root).toHaveAttribute("data-narrow-560");
      expect(root).not.toHaveAttribute("data-narrow-420");

      resizeTo(400);
      expect(root).toHaveAttribute("data-narrow-420");

      resizeTo(700);
      expect(root).not.toHaveAttribute("data-narrow-640");
      expect(root).not.toHaveAttribute("data-narrow-420");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps off-screen rows measured when the stream resizes without changing row width", async () => {
    const observers: { callback: ResizeObserverCallback; targets: Set<Element> }[] = [];
    class FakeResizeObserver {
      targets = new Set<Element>();
      constructor(callback: ResizeObserverCallback) {
        observers.push({ callback, targets: this.targets });
      }
      observe(target: Element) {
        this.targets.add(target);
      }
      unobserve(target: Element) {
        this.targets.delete(target);
      }
      disconnect() {
        this.targets.clear();
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    const flushFrames = () => {
      for (let pass = 0; pass < 2; pass++) {
        for (const cb of frames.splice(0)) cb(performance.now());
      }
    };
    try {
      const { container } = render(<SessionEditor input={input("A")} />);
      await screen.findByText("Answer A");
      const stream = container.querySelector<HTMLElement>(`.${styles.stream}`)!;
      const row = container.querySelector<HTMLElement>(`.${styles.conversationRow}`)!;
      let streamWidth = 1100;
      let rowWidth = 900;
      Object.defineProperty(stream, "clientWidth", { configurable: true, get: () => streamWidth });
      vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => ({
        width: rowWidth,
        height: 80,
        top: 0,
        bottom: 80,
        left: 0,
        right: rowWidth,
        x: 0,
        y: 0,
        toJSON() {},
      }));

      // Re-run ResizeObserver so `measured` records the capped 900px row width.
      const streamObservers = observers.filter((o) => o.targets.has(stream));
      vi.useFakeTimers();
      try {
        act(() => {
          for (const o of streamObservers) o.callback([], {} as ResizeObserver);
          vi.advanceTimersByTime(250);
        });
        act(flushFrames);
        expect(row).toHaveAttribute("data-measured");

        // Resizing the outer stream while rows remain capped at 900px must not unmark them.
        streamWidth = 1020;
        act(() => {
          for (const o of streamObservers) o.callback([], {} as ResizeObserver);
          vi.advanceTimersByTime(250);
        });
        expect(row).toHaveAttribute("data-measured");

        // Once the row itself narrows, off-screen rows are unmarked to re-measure their wrapped heights.
        streamWidth = 760;
        rowWidth = 700;
        act(() => {
          for (const o of streamObservers) o.callback([], {} as ResizeObserver);
          vi.advanceTimersByTime(250);
        });
        expect(row).not.toHaveAttribute("data-measured");
      } finally {
        vi.useRealTimers();
      }
    } finally {
      raf.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("always renders conversation rows near the view, whatever WebKit decides about off-screen rows", async () => {
    const observers: { callback: IntersectionObserverCallback; targets: Set<Element> }[] = [];
    class FakeIntersectionObserver {
      targets = new Set<Element>();
      constructor(callback: IntersectionObserverCallback) {
        observers.push({ callback, targets: this.targets });
      }
      observe(target: Element) {
        this.targets.add(target);
      }
      unobserve(target: Element) {
        this.targets.delete(target);
      }
      disconnect() {
        this.targets.clear();
      }
      takeRecords() {
        return [];
      }
    }
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    try {
      const { container } = render(<SessionEditor input={input("A")} />);
      await screen.findByText("Answer A");
      const row = container.querySelector(`.${styles.conversationRow}`)!;
      const observer = observers.find((o) => o.targets.has(row))!;
      expect(observer).toBeDefined();
      const report = (isIntersecting: boolean) =>
        act(() =>
          observer.callback([{ target: row, isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver),
        );
      report(true);
      expect(row).toHaveAttribute("data-near");
      report(false);
      expect(row).not.toHaveAttribute("data-near");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("hides the status-bar Terminal button in the local checkout and opens the worktree's terminal otherwise", async () => {
    const opened: unknown[] = [];
    const disposeTerminal = registerActions([
      { id: "terminal.openAt", title: "Open in Terminal", run: ({ arg }) => void opened.push(arg) },
    ]);
    try {
      const view = render(<SessionEditor input={input("A")} />);
      await screen.findByText("Answer A");
      expect(screen.queryByRole("button", { name: "Terminal" })).toBeNull();

      act(() =>
        useAgents.setState({
          tasks: new Map([["A", { ...task("A"), isolation: "worktree", cwd: "/worktrees/a", branch: "agent/a" }]]),
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
      expect(opened).toEqual(["/worktrees/a"]);
      view.unmount();
    } finally {
      disposeTerminal();
    }
  });
});

describe("sessions from other apps", () => {
  const openHistory = async () => {
    act(() => useAgents.setState({ docked: "A" }));
    render(<AgentsView />);
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    await waitFor(() => expect(screen.getByText("Sessions from other apps")).toBeInTheDocument());
  };

  it("lists external sessions in the history popup and imports one as a task", async () => {
    backend.external = [
      {
        provider: "claude",
        sessionId: "abc",
        title: "Login fix",
        cwd: "/work/app",
        updatedMs: Date.now(),
      },
      {
        provider: "codex",
        sessionId: "thread-1",
        title: "Add tests",
        cwd: null,
        updatedMs: 0,
      },
    ];
    await openHistory();
    expect(screen.getByText("Login fix")).toBeInTheDocument();
    expect(screen.getByText("Add tests")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "Import" })[0]!);
    });
    expect(backend.imported).toEqual([["claude", "abc"]]);
    const state = useAgents.getState();
    expect(state.tasks.get("imported-abc")?.title).toBe("Login fix");
    expect(state.external.map((e) => e.sessionId)).toEqual(["thread-1"]);
  });

  it("windows the history popup's sessions behind a Show more button", async () => {
    backend.external = Array.from({ length: 120 }, (_, i) => ({
      provider: "claude",
      sessionId: `s${i}`,
      title: `Session ${i}`,
      cwd: "/work/app",
      updatedMs: 0,
    }));
    await openHistory();
    expect(screen.getByText("Session 49")).toBeInTheDocument();
    expect(screen.queryByText("Session 50")).toBeNull();
    const more = screen.getByRole("button", { name: "Show more" });
    await act(async () => {
      fireEvent.click(more);
    });
    expect(screen.getByText("Session 50")).toBeInTheDocument();
    expect(document.activeElement?.parentElement).toContainElement(screen.getByText("Session 50"));
    expect(screen.getByText("Session 99")).toBeInTheDocument();
    expect(screen.queryByText("Session 100")).toBeNull();
    await act(async () => {
      fireEvent.click(more);
    });
    expect(screen.getByText("Session 100")).toBeInTheDocument();
    expect(document.activeElement?.parentElement).toContainElement(screen.getByText("Session 100"));
    expect(screen.getByText("Session 119")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("lists where and when a session ran in its row tooltip", async () => {
    const created = Date.parse("2026-01-02T03:04:05Z");
    const updated = Date.parse("2026-02-03T06:07:08Z");
    backend.external = [
      {
        provider: "claude",
        sessionId: "abc",
        title: "Login fix",
        cwd: "/work/app",
        updatedMs: updated,
        createdMs: created,
      },
    ];
    await openHistory();
    const row = screen.getByText("Login fix").closest("[data-tooltip]")!;
    expect(row.getAttribute("data-tooltip")).toContain("Login fix");
    expect(row.getAttribute("data-tooltip")).toContain("/work/app");
    expect(row.getAttribute("data-tooltip")).toContain(new Date(created).toLocaleString());
    expect(row.getAttribute("data-tooltip")).toContain(new Date(updated).toLocaleString());
  });

  it("shows listing errors instead of the section", async () => {
    backend.externalError = "no home";
    await openHistory();
    expect(screen.getByText("no home")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Import" })).toBeNull();
  });

  const loginFix = { provider: "claude", sessionId: "abc", title: "Login fix", cwd: "/work/app", updatedMs: 0 };

  it("keeps a session whose import fails and lets it be retried", async () => {
    backend.external = [loginFix];
    backend.importError = "boom";
    await openHistory();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Import" }));
    });
    expect(backend.imported).toEqual([["claude", "abc"]]);
    expect(screen.getByText("Login fix")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Import" })).toBeEnabled());
  });

  it("ignores a second click while an import is pending", async () => {
    backend.external = [loginFix];
    let release!: () => void;
    backend.importWait = new Promise<void>((resolve) => (release = resolve));
    await openHistory();
    const button = screen.getByRole("button", { name: "Import" });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(button).toBeDisabled();
    await act(async () => {
      fireEvent.click(button);
    });
    expect(backend.imported).toHaveLength(1);
    await act(async () => release());
  });

  const addTests = { provider: "codex", sessionId: "thread-1", title: "Add tests", cwd: null, updatedMs: 0 };

  it("leaves the import link out of the docked popup's empty list", async () => {
    backend.external = [loginFix];
    act(() => useAgents.setState({ tasks: new Map(), docked: "A" }));
    render(<AgentsView />);
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    await waitFor(() => expect(screen.getByText("Login fix")).toBeInTheDocument());
    expect(screen.getByText("No agent tasks yet")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Import Sessions…" })).toBeNull();
  });

  it("keeps two pending imports disabled", async () => {
    backend.external = [loginFix, addTests];
    let release!: () => void;
    backend.importWait = new Promise<void>((resolve) => (release = resolve));
    await openHistory();
    const [first, second] = screen.getAllByRole("button", { name: "Import" });
    await act(async () => {
      fireEvent.click(first!);
    });
    await act(async () => {
      fireEvent.click(second!);
    });
    expect(first).toBeDisabled();
    expect(second).toBeDisabled();
    expect(backend.imported).toHaveLength(2);
    await act(async () => release());
    await waitFor(() => expect(screen.queryByRole("button", { name: "Import" })).toBeNull());
  });

  it("keeps a pending import disabled after closing and reopening the popup", async () => {
    backend.external = [loginFix];
    let release!: () => void;
    backend.importWait = new Promise<void>((resolve) => (release = resolve));
    await openHistory();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Import" }));
    });
    const history = screen.getByRole("button", { name: "Agent sessions" });
    fireEvent.click(history);
    fireEvent.click(history);
    await waitFor(() => expect(screen.getByRole("button", { name: "Import" })).toBeDisabled());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Import" }));
    });
    expect(backend.imported).toHaveLength(1);
    await act(async () => release());
  });
});

describe("batch import", () => {
  const session = (sessionId: string, title: string) => ({
    provider: "claude",
    sessionId,
    title,
    cwd: null,
    updatedMs: 0,
    createdMs: null,
    inUse: false,
    forkable: true,
    parentSessionId: null,
    worktree: null,
  });
  const a = session("a", "First");
  const b = session("b", "Second");
  beforeEach(() => {
    backend.external = [a, b];
    useAgents.setState({ sessionLocation: "toolWindow", docked: null });
  });

  it("opens the task when importing one session", async () => {
    await act(() => importExternalSessions([a]));
    expect(backend.imported).toEqual([["claude", "a"]]);
    expect(useAgents.getState().docked).toBe("imported-a");
  });

  describe("refresh imported session", () => {
    const id = "imported-a";
    const original: AgentEntry[] = [{ type: "agent", text: "First reply" }];
    beforeEach(async () => {
      await act(() => importExternalSessions([a]));
      useAgents.setState({ entries: new Map([[id, original]]) });
      vi.mocked(commands.agentRefreshSession).mockClear();
    });

    it("offers refresh on the imported task and shows appended CLI replies once", async () => {
      const imported = useAgents.getState().tasks.get(id)!;
      expect(taskMenu([imported])).toContainEqual(
        expect.objectContaining({ action: "agents.refreshSession", arg: id }),
      );
      const latest: AgentEntry[] = [...original, { type: "agent", text: "CLI follow-up" }];
      backend.entries.set(id, latest);
      await executeAction("agents.refreshSession", id);
      expect(commands.agentRefreshSession).toHaveBeenCalledWith(id);
      expect(useAgents.getState().entries.get(id)).toEqual(latest);
      await executeAction("agents.refreshSession", id);
      expect(useAgents.getState().entries.get(id)).toEqual(latest);
    });

    it("keeps the conversation and reports a failed reread", async () => {
      vi.mocked(commands.agentRefreshSession).mockRejectedValueOnce(new Error("Recording missing"));
      await executeAction("agents.refreshSession", id);
      expect(backend.errors).toEqual([["Couldn't refresh the session", "Recording missing"]]);
      expect(useAgents.getState().entries.get(id)).toEqual(original);
    });

    it("keeps the newer refresh when the first snapshot returns last", async () => {
      const wait = deferred<void>();
      const first: AgentEntry[] = [...original, { type: "agent", text: "A" }];
      const latest: AgentEntry[] = [...first, { type: "agent", text: "B" }];
      const read = vi
        .fn()
        .mockImplementationOnce(async () => {
          await wait.promise;
          return { status: "ok", data: { entries: first, images: [] } };
        })
        .mockResolvedValue({ status: "ok", data: { entries: latest, images: [] } });
      vi.spyOn(commands as { agentConversation: unknown }, "agentConversation", "get").mockReturnValue(read);
      const pending = executeAction("agents.refreshSession", id);
      await waitFor(() => expect(read).toHaveBeenCalledOnce());
      await executeAction("agents.refreshSession", id);
      wait.resolve();
      await pending;
      expect(useAgents.getState().entries.get(id)).toEqual(latest);
    });

    it("respects local turns in task metadata before loading history", async () => {
      const task = { ...useAgents.getState().tasks.get(id)!, imported: false };
      useAgents.setState({ tasks: new Map([[id, task]]), entries: new Map() });
      expect(taskMenu([task])).not.toContainEqual(expect.objectContaining({ action: "agents.refreshSession" }));
      expect(await executeAction("agents.refreshSession", id)).toBe(false);
      expect(commands.agentRefreshSession).not.toHaveBeenCalled();
    });

    it("offers refresh for an idle OpenCode task even after local turns", async () => {
      const task = { ...useAgents.getState().tasks.get(id)!, imported: false, provider: "opencode" };
      useAgents.setState({
        tasks: new Map([[id, task]]),
        entries: new Map([
          [id, [...original, { type: "user", text: "IDE", sentMs: 1000, attachments: [], images: [] }]],
        ]),
      });
      expect(taskMenu([task])).toContainEqual(expect.objectContaining({ action: "agents.refreshSession", arg: id }));
      await executeAction("agents.refreshSession", id);
      expect(commands.agentRefreshSession).toHaveBeenCalledWith(id);
    });

    it("does not offer refresh after an IDE message", async () => {
      const imported = useAgents.getState().tasks.get(id)!;
      useAgents.setState({
        entries: new Map([
          [id, [...original, { type: "user", text: "IDE", sentMs: 1000, attachments: [], images: [] }]],
        ]),
      });
      expect(taskMenu([imported])).not.toContainEqual(expect.objectContaining({ action: "agents.refreshSession" }));
      expect(await executeAction("agents.refreshSession", id)).toBe(false);
      expect(commands.agentRefreshSession).not.toHaveBeenCalled();
    });

    it("disables refresh while the task is running", async () => {
      const imported = useAgents.getState().tasks.get(id)!;
      useAgents.setState({ tasks: new Map([[id, { ...imported, status: "running" }]]) });
      expect(await executeAction("agents.refreshSession", id)).toBe(false);
      expect(commands.agentRefreshSession).not.toHaveBeenCalled();
    });
  });

  it("imports several in order without opening any", async () => {
    const progress: number[] = [];
    await act(() => importExternalSessions([b, a], (done) => progress.push(done)));
    expect(backend.imported).toEqual([
      ["claude", "b"],
      ["claude", "a"],
    ]);
    expect(progress).toEqual([1, 2]);
    expect(useAgents.getState().docked).toBeNull();
    expect(useAgents.getState().tasks.has("imported-a")).toBe(true);
    expect(useAgents.getState().tasks.has("imported-b")).toBe(true);
    expect(useAgents.getState().importing.size).toBe(0);
  });

  it("keeps going after a failure and reports every failure once", async () => {
    backend.importErrors.set("a", "that session is already a task");
    await act(() => importExternalSessions([a, b]));
    expect(useAgents.getState().tasks.has("imported-b")).toBe(true);
    expect(backend.errors).toHaveLength(1);
    expect(backend.errors[0]![0]).toBe("A session could not be imported");
    expect(backend.errors[0]![1]).toContain("First: that session is already a task");
  });

  it("drops a scan that finishes after the project disconnects", async () => {
    let release!: () => void;
    backend.externalWait = new Promise<void>((resolve) => (release = resolve));
    const scan = refreshExternalSessions();
    act(() => disconnect());
    await act(async () => release());
    await act(() => scan);
    expect(useAgents.getState().external).toEqual([]);
  });

  it("forgets the listed sessions on disconnect", () => {
    act(() => useAgents.setState({ external: [a], externalError: "no home" }));
    act(() => disconnect());
    expect(useAgents.getState().external).toEqual([]);
    expect(useAgents.getState().externalError).toBeNull();
  });

  it("reports all failures when every import fails", async () => {
    backend.importError = "unknown agent";
    await act(() => importExternalSessions([a, b]));
    expect(useAgents.getState().docked).toBeNull();
    expect(backend.errors).toHaveLength(1);
    expect(backend.errors[0]![1]).toContain("First: unknown agent");
    expect(backend.errors[0]![1]).toContain("Second: unknown agent");
  });

  it("marks the whole batch pending from the start", async () => {
    let release!: () => void;
    backend.importWait = new Promise<void>((resolve) => (release = resolve));
    const batch = importExternalSessions([a, b]);
    expect([...useAgents.getState().importing]).toEqual(["claude:a", "claude:b"]);
    await act(async () => release());
    await act(() => batch);
    expect(useAgents.getState().importing.size).toBe(0);
  });

  it("stops at an abort and frees the sessions it did not reach", async () => {
    let release!: () => void;
    backend.importWait = new Promise<void>((resolve) => (release = resolve));
    const controller = new AbortController();
    const batch = importExternalSessions([a, b], undefined, controller.signal);
    controller.abort();
    await act(async () => release());
    await act(() => batch);
    expect(backend.imported).toEqual([["claude", "a"]]);
    expect(useAgents.getState().importing.size).toBe(0);
    expect(useAgents.getState().tasks.has("imported-a")).toBe(true);
    expect(backend.errors).toEqual([]);
  });

  it("stops a batch when the project disconnects", async () => {
    let release!: () => void;
    backend.importWait = new Promise<void>((resolve) => (release = resolve));
    let finished = false;
    const batch = importExternalSessions([a, b]).then(() => (finished = true));
    act(() => disconnect());
    await act(async () => release());
    await act(() => batch);
    expect(finished).toBe(true);
    expect(backend.imported).toEqual([["claude", "a"]]);
    expect(backend.errors).toEqual([]);
  });
});

describe("fork external session", () => {
  it("forks a recorded session into a new task and opens it", async () => {
    backend.external = [{ provider: "claude", sessionId: "a", title: "First", cwd: "/work/app", updatedMs: 0 }];
    useAgents.setState({ sessionLocation: "toolWindow", docked: null });
    await act(() => forkExternalSession("claude", "a", "/work/app"));
    expect(backend.forked).toEqual([["claude", "a", "/work/app"]]);
    expect(useAgents.getState().docked).toBe("forked-a");
    expect(useAgents.getState().tasks.has("forked-a")).toBe(true);
    expect(useAgents.getState().external).toHaveLength(0);
    expect(useAgents.getState().importing.size).toBe(0);
  });
});

describe("import sessions dialog", () => {
  const sessions = [
    { provider: "claude", sessionId: "abc", title: "Login fix", cwd: "/work/app", updatedMs: 0, forkable: true },
    { provider: "codex", sessionId: "thread-1", title: "Add tests", cwd: null, updatedMs: 0, forkable: true },
    {
      provider: "jcode",
      sessionId: "session_one",
      title: "Parser fix",
      cwd: "/work/app",
      updatedMs: 0,
      forkable: true,
    },
  ];
  const third = {
    provider: "claude",
    sessionId: "c3",
    title: "Fix flaky test",
    cwd: "/work/api",
    updatedMs: 0,
    createdMs: null,
    inUse: false,
    forkable: true,
    parentSessionId: null,
    worktree: null,
  };
  const open = () => {
    render(<ImportSessionsOverlay />);
    act(() => showImportSessions());
  };
  const row = (title: RegExp) => screen.getByRole("option", { name: title });
  const primary = { metaKey: true, ctrlKey: true };
  const listed = async (title: string) => waitFor(() => expect(screen.getByText(title)).toBeInTheDocument());

  it("names the dialog", async () => {
    backend.external = sessions;
    open();
    await listed("Login fix");
    expect(screen.getByRole("dialog", { name: "Import Sessions" })).toBeInTheDocument();
  });

  it("labels a jcode session with its provider name", async () => {
    backend.external = sessions;
    useAgents.setState({ providers: [{ ...claudeProvider, id: "jcode", name: "Jcode" }] });
    try {
      open();
      await listed("Parser fix");
      expect(within(row(/Parser fix/)).getByLabelText("Jcode")).toBeInTheDocument();
    } finally {
      useAgents.setState({ providers: [] });
    }
  });

  const parentSession = {
    provider: "claude",
    sessionId: "parent",
    title: "Plan the work",
    cwd: "/work/app",
    updatedMs: 0,
    createdMs: null,
    inUse: false,
    forkable: true,
    parentSessionId: null,
    worktree: null,
  };
  const subSession = {
    ...parentSession,
    sessionId: "child",
    title: "Explore the code",
    forkable: false,
    parentSessionId: "parent",
  };

  it("lists a session's subagents under it, dimmed, and imports the parent alone", async () => {
    backend.external = [parentSession, subSession];
    useAgents.setState({ sessionLocation: "toolWindow" });
    open();
    await listed("Plan the work");
    const parent = row(/Plan the work/);
    expect(
      within(screen.getByText("Explore the code").closest('[role="presentation"]') as HTMLElement).getByLabelText(
        "Subagent",
      ),
    ).toBeInTheDocument();
    expect(within(parent).getByRole("button", { name: "Show subagents" })).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(parent);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Import" }));
    });
    expect(backend.imported).toEqual([["claude", "parent"]]);
  });

  it("takes a session's subagents out of the list with it", async () => {
    const other = { ...parentSession, sessionId: "other", title: "Another session" };
    const nested = { ...subSession, sessionId: "nested", title: "Nested work", parentSessionId: "child" };
    backend.external = [parentSession, subSession, nested, other];
    useAgents.setState({ sessionLocation: "toolWindow" });
    open();
    await listed("Plan the work");
    expect(ownSessions(useAgents.getState().external).map((s) => s.sessionId)).toEqual(["parent", "other"]);
    await act(() => importExternalSessions([parentSession]));
    expect(useAgents.getState().external.map((s) => s.sessionId)).toEqual(["other"]);
    expect(screen.queryByText("Explore the code")).toBeNull();
  });

  it("does not let a subagent be chosen on its own", async () => {
    backend.external = [parentSession, subSession];
    open();
    await listed("Plan the work");
    fireEvent.click(screen.getByText("Explore the code"));
    expect(highlighted()).toEqual([expect.stringContaining("Plan the work")]);
  });

  it("hides a session's subagents when the parent is collapsed", async () => {
    backend.external = [parentSession, subSession];
    open();
    await listed("Explore the code");
    fireEvent.click(screen.getByRole("button", { name: "Show subagents" }));
    await waitFor(() => expect(screen.queryByText("Explore the code")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Show subagents" }));
    await waitFor(() => expect(screen.getByText("Explore the code")).toBeInTheDocument());
  });

  it("keeps a matching subagent with its parent, so the row points at something", async () => {
    backend.external = [parentSession, subSession, third];
    open();
    await listed("Plan the work");
    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "Explore" } });
    expect(screen.getByText("Plan the work")).toBeInTheDocument();
    expect(screen.getByText("Explore the code")).toBeInTheDocument();
    expect(screen.queryByText("Fix flaky test")).toBeNull();
  });

  it("keeps a subagent whose parent is not listed as a session of its own", async () => {
    backend.external = [{ ...subSession, parentSessionId: "gone" }];
    useAgents.setState({ sessionLocation: "toolWindow" });
    open();
    await listed("Explore the code");
    fireEvent.click(screen.getByText("Explore the code"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Import" }));
    });
    expect(backend.imported).toEqual([["claude", "child"]]);
  });

  it("imports the selected session and opens it", async () => {
    backend.external = sessions;
    useAgents.setState({ sessionLocation: "toolWindow" });
    open();
    await listed("Login fix");
    fireEvent.click(row(/Login fix/));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Import" }));
    });
    expect(backend.imported).toEqual([["claude", "abc"]]);
    expect(useAgents.getState().docked).toBe("imported-abc");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("imports several with ⌘-click and opens none", async () => {
    backend.external = sessions;
    useAgents.setState({ sessionLocation: "toolWindow" });
    open();
    await listed("Login fix");
    fireEvent.click(row(/Login fix/));
    fireEvent.click(row(/Add tests/), primary);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Import 2" }));
    });
    expect(backend.imported).toEqual([
      ["claude", "abc"],
      ["codex", "thread-1"],
    ]);
    expect(useAgents.getState().docked).toBeNull();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("imports the selection on Enter and on a double-click", async () => {
    backend.external = [...sessions, third];
    open();
    await listed("Login fix");
    fireEvent.click(row(/Login fix/));
    fireEvent.click(row(/Fix flaky test/), primary);
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("listbox"), { key: "Enter" });
    });
    expect(backend.imported).toEqual([
      ["claude", "abc"],
      ["claude", "c3"],
    ]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    backend.imported = [];
    backend.external = [sessions[1]!];
    act(() => showImportSessions());
    await listed("Add tests");
    await act(async () => {
      fireEvent.doubleClick(row(/Add tests/));
    });
    expect(backend.imported).toEqual([["codex", "thread-1"]]);
  });

  it("selects a range with ⇧-click", async () => {
    backend.external = [...sessions, third];
    open();
    await listed("Login fix");
    fireEvent.click(row(/Login fix/));
    fireEvent.click(row(/Fix flaky test/), { shiftKey: true });
    expect(screen.getByRole("button", { name: "Import 4" })).toBeEnabled();
  });

  it("selects only the visible rows with ⌘A and Select All", async () => {
    backend.external = [...sessions, third];
    open();
    await listed("Login fix");
    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "fix" } });
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "a", ...primary });
    expect(screen.getByRole("button", { name: "Import 3" })).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "" } });
    expect(screen.getByRole("button", { name: "Import 3" })).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "fix" } });
    fireEvent.click(row(/Login fix/));
    expect(screen.getByRole("button", { name: "Import" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Select All" }));
    expect(screen.getByRole("button", { name: "Import 3" })).toBeEnabled();
  });

  it("closes before showing the batch's errors", async () => {
    backend.external = sessions;
    backend.importError = "boom";
    backend.errorWait = new Promise<void>(() => {});
    open();
    await listed("Login fix");
    fireEvent.click(screen.getByRole("button", { name: "Select All" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Import 3" }));
    });
    await waitFor(() => expect(backend.errors).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(backend.errors[0]![0]).toBe("Some sessions could not be imported");
  });

  it("says when no session matches the filter", async () => {
    backend.external = sessions;
    open();
    await listed("Login fix");
    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "zzz" } });
    expect(screen.getByText("No matching sessions")).toBeInTheDocument();
    expect(screen.queryByText("No sessions from other apps")).toBeNull();
  });

  it("leaves Home and End to the filter text", async () => {
    backend.external = sessions;
    open();
    await listed("Login fix");
    const filter = screen.getByLabelText("Filter sessions");
    expect(fireEvent.keyDown(filter, { key: "Home" })).toBe(true);
    expect(fireEvent.keyDown(filter, { key: "End" })).toBe(true);
    expect(fireEvent.keyDown(filter, { key: "ArrowDown" })).toBe(false);
  });

  it("drives the list from the filter as a combobox", async () => {
    backend.external = sessions;
    open();
    await listed("Login fix");
    const box = screen.getByRole("combobox", { name: "Filter sessions" });
    expect(box.getAttribute("aria-controls")).toBe(screen.getByRole("listbox").id);
    fireEvent.click(row(/Add tests/));
    expect(box.getAttribute("aria-activedescendant")).toBe(row(/Add tests/).id);
  });

  it("filters by title, folder, and session id, including past the first 50 sessions", async () => {
    const older = Array.from({ length: 55 }, (_, i) => ({
      provider: "copilot",
      sessionId: `older-${i}`,
      title: i === 53 ? "Storage team work summary" : `Routine sync ${i}`,
      cwd: "/work",
      updatedMs: 0,
    }));
    backend.external = [...sessions, third, ...older];
    open();
    await listed("Login fix");
    expect(screen.queryByText("Storage team work summary")).toBeNull();
    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "work/api" } });
    expect(screen.queryByText("Login fix")).toBeNull();
    expect(screen.getByText("Fix flaky test")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "ADD" } });
    expect(screen.getByText("Add tests")).toBeInTheDocument();
    expect(screen.queryByText("Fix flaky test")).toBeNull();
    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "THREAD-1" } });
    expect(screen.getByText("Add tests")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "Storage team" } });
    expect(screen.getByText("Storage team work summary")).toBeInTheDocument();
    expect(screen.queryByText("Only the 50 most recent sessions are shown.")).toBeNull();
  });

  it("does not import a session that the filter hides", async () => {
    backend.external = [...sessions, third];
    open();
    await listed("Login fix");
    fireEvent.click(row(/Login fix/));
    fireEvent.click(row(/Add tests/), primary);
    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "login" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Import" }));
    });
    expect(backend.imported).toEqual([["claude", "abc"]]);
  });

  it("disables Import when every selected session is filtered out", async () => {
    backend.external = [...sessions, third];
    open();
    await listed("Login fix");
    fireEvent.click(row(/Login fix/));
    fireEvent.click(row(/Add tests/), primary);
    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "flaky" } });
    expect(screen.getByRole("button", { name: "Import" })).toBeDisabled();
    expect(highlighted()).toEqual([]);
  });

  const highlighted = () =>
    screen
      .queryAllByRole("option")
      .filter((o) => o.getAttribute("aria-selected") === "true")
      .map((o) => o.textContent);

  it("highlights exactly the sessions it will import after the filter narrows", async () => {
    backend.external = [...sessions, third];
    open();
    await listed("Login fix");
    fireEvent.click(row(/Fix flaky test/));
    fireEvent.click(row(/Login fix/), primary);
    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "test" } });
    expect(highlighted()).toEqual([expect.stringContaining("Fix flaky test")]);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Import" }));
    });
    expect(backend.imported).toEqual([["claude", "c3"]]);
  });

  it("keeps listing the batch while it imports", async () => {
    backend.external = [...sessions, third];
    let release!: () => void;
    backend.importWait = new Promise<void>((resolve) => (release = resolve));
    open();
    await listed("Login fix");
    fireEvent.click(screen.getByRole("button", { name: "Select All" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Import 4" }));
    });
    expect(highlighted()).toHaveLength(4);
    expect(screen.queryByText("No sessions from other apps")).toBeNull();
    await act(async () => release());
  });

  it("shows progress, and Cancel stops the rest of the batch", async () => {
    backend.external = [...sessions, third];
    let release!: () => void;
    backend.importWait = new Promise<void>((resolve) => (release = resolve));
    open();
    await listed("Login fix");
    fireEvent.click(row(/Login fix/));
    fireEvent.click(row(/Add tests/), primary);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Import 2" }));
    });
    expect(screen.getByText("Importing 1 of 2…")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => release());
    await waitFor(() => expect(useAgents.getState().importing.size).toBe(0));
    expect(backend.imported).toEqual([["claude", "abc"]]);
    act(() => showImportSessions());
    await listed("Add tests");
  });

  it("forks by default when another app has a chosen session open", async () => {
    backend.external = [...sessions, { ...third, inUse: true }];
    open();
    await listed("Fix flaky test");
    expect(row(/Login fix/)).not.toHaveTextContent("In use");
    expect(row(/Fix flaky test/)).toHaveTextContent("In use");
    expect(screen.getByRole("button", { name: "Import" })).toHaveAttribute("data-dialog-default");
    fireEvent.click(row(/Login fix/));
    fireEvent.click(row(/Fix flaky test/), primary);
    expect(screen.getByText(/Another app has this session open/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fork 2" })).toHaveAttribute("data-dialog-default");
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("listbox"), { key: "Enter" });
    });
    expect(backend.imported).toEqual([]);
    expect(backend.forked.map(([provider, id]) => [provider, id])).toEqual([
      ["claude", "abc"],
      ["claude", "c3"],
    ]);
  });

  it("shows the full title and folder as a row tooltip", async () => {
    backend.external = sessions;
    open();
    await listed("Login fix");
    expect(
      row(/Login fix/)
        .querySelector("[data-tooltip]")
        ?.getAttribute("data-tooltip"),
    ).toBe("Login fix\n/work/app");
  });

  it("lists every session and filters all of them, not only the 50 newest", async () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        provider: "claude",
        sessionId: `s${i}`,
        title: i === 115 ? "Storage team work summary" : `Routine sync ${i}`,
        cwd: null,
        updatedMs: 0,
        parentSessionId: null,
      }));
    backend.external = many(120);
    open();
    await listed("Routine sync 0");
    expect(screen.queryByText(/most recent sessions are shown/)).toBeNull();
    // Select All covers every session, not a first page of them.
    fireEvent.click(screen.getByRole("button", { name: "Select All" }));
    expect(screen.getByRole("button", { name: /^Import/ })).toHaveTextContent("120");
    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "Storage team" } });
    expect(await screen.findByRole("option", { name: /Storage team work summary/ })).toBeInTheDocument();
  });

  it("never shows rows from before the scan", async () => {
    act(() => useAgents.setState({ external: [{ ...third, title: "Old session" }] }));
    let release!: () => void;
    backend.externalWait = new Promise<void>((resolve) => (release = resolve));
    backend.external = sessions;
    open();
    expect(screen.queryByText("Old session")).toBeNull();
    await act(async () => release());
    await listed("Login fix");
    expect(screen.queryByText("Old session")).toBeNull();
  });

  it("scans again each time it opens", async () => {
    open();
    await waitFor(() => expect(backend.externalCalls).toBe(1));
    act(() => hideImportSessions());
    act(() => showImportSessions());
    await waitFor(() => expect(backend.externalCalls).toBe(2));
  });

  it("says so when nothing can be imported, after the scan", async () => {
    let release!: () => void;
    backend.externalWait = new Promise<void>((resolve) => (release = resolve));
    open();
    expect(screen.queryByText("No sessions from other apps")).toBeNull();
    await act(async () => release());
    await waitFor(() => expect(screen.getByText("No sessions in this project")).toBeInTheDocument());
  });

  it("lists every project when All projects is chosen, and names the folder of each", async () => {
    useProject.setState({ project: { root: "/work/app" } as never });
    backend.external = [...sessions, third];
    open();
    await listed("Login fix");
    expect(backend.externalScopes).toEqual(["project"]);
    expect(screen.queryByText("api")).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "All projects" }));
    await waitFor(() => expect(backend.externalScopes).toEqual(["project", "all"]));
    await listed("Fix flaky test");
    // Another project's session names its own folder, not the whole path.
    expect(within(row(/Fix flaky test/)).getByText("api")).toBeInTheDocument();
    // A session of the open project keeps the folder it always had.
    expect(within(row(/Login fix/)).queryByText("app")).toBeNull();
    expect(useAgents.getState().externalScope).toBe("all");
  });

  describe("in a Git repository", () => {
    const inWorktree = (id: string, title: string, path: string, branch: string | null, missing = false) => ({
      ...third,
      sessionId: id,
      title,
      cwd: path,
      worktree: { path, branch, missing },
    });
    const openRepository = async () => {
      useProject.setState({ project: { root: "/work/app", isGit: true } as never });
      open();
      fireEvent.click(await screen.findByRole("radio", { name: "This repository" }));
      await waitFor(() => expect(backend.externalScopes.at(-1)).toBe("repository"));
    };

    it("lists the sessions of every worktree with its folder and branch", async () => {
      backend.external = [
        inWorktree("w1", "Main work", "/work/app", "main"),
        { ...inWorktree("w2", "Login form", "/work/app-login", "feature/login"), cwd: "/work/app-login/web" },
        inWorktree("w3", "Bisect", "/work/app-bisect", null),
        { ...inWorktree("w4", "Windows", "C:/work/app-win", "win"), cwd: "C:\\work\\app-win\\web" },
      ];
      await openRepository();
      await listed("Login form");
      expect(within(row(/Main work/)).getByText("main")).toBeInTheDocument();
      expect(within(row(/Main work/)).queryByText("app")).toBeNull();
      expect(within(row(/Login form/)).getByText("feature/login")).toBeInTheDocument();
      expect(within(row(/Login form/)).getByText("app-login/web")).toBeInTheDocument();
      expect(within(row(/Bisect/)).getByText("app-bisect")).toBeInTheDocument();
      expect(within(row(/Windows/)).getByText("app-win/web")).toBeInTheDocument();

      fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "FEATURE/" } });
      expect(screen.getAllByRole("option")).toHaveLength(1);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Import" }));
      });
      expect(backend.imported).toEqual([["claude", "w2"]]);
    });

    it("neither imports nor forks a session whose worktree folder is missing", async () => {
      backend.external = [
        inWorktree("w1", "Deleted tree", "/work/app-old", "old", true),
        inWorktree("w2", "Login form", "/work/app-login", "feature/login"),
        inWorktree("w3", "Signup form", "/work/app-login", "feature/login"),
      ];
      await openRepository();
      await listed("Deleted tree");
      fireEvent.click(row(/Deleted tree/));
      expect(within(row(/Deleted tree/)).getByText("Missing")).toBeInTheDocument();
      expect(screen.getByText(/folder this session ran in is missing/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Import" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Fork" })).toBeDisabled();
      await act(async () => {
        fireEvent.keyDown(screen.getByRole("listbox"), { key: "Enter" });
      });
      expect(backend.imported).toEqual([]);

      // Select All takes the ones that can continue.
      fireEvent.click(screen.getByRole("button", { name: "Select All" }));
      expect(screen.queryByText(/folder this session ran in is missing/)).toBeNull();
      expect(screen.getByRole("button", { name: "Import 2" })).toBeEnabled();
    });

    it("falls back to the project where there is no repository, and keeps the choice", async () => {
      act(() => useSessionListOptions.setState({ scope: "repository" }));
      useProject.setState({ project: { root: "/work/notes", isGit: false } as never });
      backend.external = sessions;
      open();
      await listed("Login fix");
      expect(backend.externalScopes).toEqual(["project"]);
      expect(screen.queryByRole("radio", { name: "This repository" })).toBeNull();
      expect(screen.getByRole("radio", { name: "This project" })).toBeChecked();
      expect(useSessionListOptions.getState().scope).toBe("repository");
    });
  });

  it("orders the sessions by the chosen sort", async () => {
    const rows = [
      { ...sessions[0]!, sessionId: "old", title: "Older", updatedMs: 100 },
      { ...sessions[0]!, sessionId: "new", title: "Newer", updatedMs: 300 },
      { ...sessions[0]!, sessionId: "live", title: "Live now", updatedMs: 200, inUse: true },
    ];
    backend.external = rows;
    open();
    await listed("Newer");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toMatchObject([
      expect.stringContaining("Newer"),
      expect.stringContaining("Live now"),
      expect.stringContaining("Older"),
    ]);

    const sortTrigger = () => screen.getByRole("button", { name: "Sort sessions" });
    fireEvent.click(sortTrigger());
    fireEvent.click(screen.getByRole("option", { name: /Oldest first/ }));
    await waitFor(() => expect(sortTrigger()).toHaveTextContent("Oldest first"));
    await waitFor(() => expect(screen.getAllByRole("option")[0]?.textContent).toContain("Older"));

    fireEvent.click(sortTrigger());
    fireEvent.click(screen.getByRole("option", { name: /In use first/ }));
    await waitFor(() => expect(sortTrigger()).toHaveTextContent("In use first"));
    await waitFor(() => expect(screen.getAllByRole("option")[0]?.textContent).toContain("Live now"));
  });

  it("shows listing errors instead of rows", async () => {
    backend.external = sessions;
    backend.externalError = "no home";
    open();
    await waitFor(() => expect(screen.getByText("no home")).toBeInTheDocument());
    expect(screen.queryByRole("option")).toBeNull();
    expect(screen.getByRole("button", { name: "Import" })).toBeDisabled();
  });

  it("opens from the empty task list", () => {
    act(() => useAgents.setState({ tasks: new Map() }));
    render(<AgentsView />);
    fireEvent.click(screen.getByRole("button", { name: "Import Sessions…" }));
    expect(useAgents.getState().importOpen).toBe(true);
  });

  it("closes when the project disconnects", async () => {
    backend.external = sessions;
    open();
    await listed("Login fix");
    act(() => disconnect());
    expect(useAgents.getState().importOpen).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  const stubExternalScans = () => {
    type ScanResult = Awaited<ReturnType<typeof commands.agentExternalSessions>>;
    const pending: Array<{ scope: string; gate: ReturnType<typeof deferred<ScanResult>> }> = [];
    vi.spyOn(commands, "agentExternalSessions").mockImplementation((scope) => {
      const gate = deferred<ScanResult>();
      pending.push({ scope, gate });
      return gate.promise;
    });
    return pending;
  };
  const projectRow = { ...third, sessionId: "p1", title: "Project only", cwd: "/work/app" };
  const allRow = { ...third, sessionId: "a1", title: "Other repo session", cwd: "/work/other" };

  it.each(["resolve", "reject"] as const)(
    "keeps project sessions and settles the spinner when an older all scan %ss late",
    async (outcome) => {
      const scans = stubExternalScans();
      act(() => useSessionListOptions.setState({ scope: "all" }));
      open();
      fireEvent.click(screen.getByRole("radio", { name: "This project" }));
      expect(scans.map((s) => s.scope)).toEqual(["all", "project"]);
      await act(async () => scans[1]!.gate.resolve({ status: "ok", data: [projectRow] }));
      await listed("Project only");
      await act(async () => {
        if (outcome === "resolve") scans[0]!.gate.resolve({ status: "ok", data: [allRow] });
        else scans[0]!.gate.reject(new Error("stale scan failed"));
      });
      expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();
      expect(screen.getByText("Project only")).toBeInTheDocument();
      expect(screen.queryByText("Other repo session")).toBeNull();
      expect(useAgents.getState().externalScope).toBe("project");
      expect(useAgents.getState().externalError).toBeNull();
    },
  );

  it("keeps AgentsView project sessions when a slow dialog scan finishes after close", async () => {
    const scans = stubExternalScans();
    act(() => useAgents.setState({ docked: "A" }));
    act(() => useSessionListOptions.setState({ scope: "all" }));
    open();
    act(() => hideImportSessions());
    render(<AgentsView />);
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    expect(scans.map((s) => s.scope)).toEqual(["all", "project"]);
    await act(async () => scans[1]!.gate.resolve({ status: "ok", data: [projectRow] }));
    await listed("Project only");
    await act(async () => scans[0]!.gate.resolve({ status: "ok", data: [allRow] }));
    expect(useAgents.getState().external).toEqual([projectRow]);
    expect(useAgents.getState().externalScope).toBe("project");
    expect(screen.queryByText("Other repo session")).toBeNull();
  });

  it("ignores a late all scan across a rapid project -> all -> project round trip", async () => {
    const scans = stubExternalScans();
    const freshRow = { ...third, sessionId: "p2", title: "Fresh project session", cwd: "/work/app" };
    open();
    await act(async () => scans[0]!.gate.resolve({ status: "ok", data: [projectRow] }));
    await listed("Project only");
    fireEvent.click(screen.getByRole("radio", { name: "All projects" }));
    fireEvent.click(screen.getByRole("radio", { name: "This project" }));
    expect(scans.map((s) => s.scope)).toEqual(["project", "all", "project"]);
    await act(async () => scans[2]!.gate.resolve({ status: "ok", data: [freshRow] }));
    await listed("Fresh project session");
    await act(async () => scans[1]!.gate.resolve({ status: "ok", data: [allRow] }));
    expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();
    expect(screen.getByText("Fresh project session")).toBeInTheDocument();
    expect(screen.queryByText("Other repo session")).toBeNull();
    expect(useAgents.getState().externalScope).toBe("project");
  });
});

describe("changes refresh", () => {
  it("coalesces a burst of six edits without losing the final revision", async () => {
    vi.useFakeTimers();
    useAgents.setState({ docked: "A" });
    let revision = 0;
    let active = 0;
    let peak = 0;
    const reads = vi.spyOn(commands, "agentChanges").mockImplementation(async () => {
      const added = revision;
      peak = Math.max(peak, ++active);
      // The oldest snapshot arrives last if the reads overlap.
      await new Promise((done) => setTimeout(done, added === 1 ? 6000 : 3000));
      active--;
      return {
        status: "ok",
        data: [{ path: "/project/a", relPath: "a", kind: "modified", added, removed: 0, oldPath: null, repo: null }],
      };
    });
    for (let i = 0; i < 6; i++) {
      revision++;
      scheduleChanges("A");
      // oxlint-disable-next-line no-await-in-loop -- fake timers advance in fixed steps so each burst is observed in order
      await vi.advanceTimersByTimeAsync(500);
    }
    await vi.runAllTimersAsync();
    const finalRevision = useAgents.getState().changes.get("A")?.[0]?.added;
    expect({ starts: reads.mock.calls.length, peak, finalRevision }).toEqual({ starts: 2, peak: 1, finalRevision: 6 });
  });

  it("accept and rollback await their trailing read, not an earlier read or the next burst", async () => {
    vi.useFakeTimers();
    useAgents.setState({ docked: "A" });
    const reads = vi.spyOn(commands, "agentChanges").mockImplementation(async () => {
      const data = backend.changes;
      await new Promise((done) => setTimeout(done, 1000));
      return { status: "ok", data };
    });
    void refreshChanges("A");
    const accepted = vi.fn();
    const rolledBack = vi.fn();
    void acceptChanges("A", null).then(accepted);
    void rollbackChanges("A", null).then(rolledBack);
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(accepted).not.toHaveBeenCalled();
    expect(rolledBack).not.toHaveBeenCalled();

    backend.changes = [
      { path: "/project/b", relPath: "b", kind: "deleted", added: 0, removed: 1, oldPath: null, repo: null },
    ];
    scheduleChanges("A"); // Fresh demand during the trailing read needs another pass.
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads).toHaveBeenCalledTimes(3);
    expect(accepted).toHaveBeenCalledOnce();
    expect(rolledBack).toHaveBeenCalledOnce();
    await vi.runAllTimersAsync();
    expect(useAgents.getState().changes.get("A")).toEqual(backend.changes);
  });

  it("waits for both change views, samples options on rerun, and doesn't block another task", async () => {
    vi.useFakeTimers();
    useAgents.setState((s) => ({ tasks: new Map(s.tasks).set("A", { ...task("A"), isolation: "worktree" }) }));
    useChangesOptions.setState({ groupByCommit: true, scope: "turn" });
    const lastTurn = deferred<Awaited<ReturnType<typeof commands.agentChanges>>>();
    const flat = vi.spyOn(commands, "agentChanges").mockImplementationOnce(() => lastTurn.promise);
    const grouped = vi.spyOn(commands, "agentGroupedChanges");
    scheduleChanges("A"); // Already covered by the manual read below.
    const first = refreshChanges("A");
    const next = refreshChanges("A");
    useChangesOptions.setState({ scope: "task" });
    await refreshChanges("B");
    expect(grouped.mock.calls).toEqual([["A"]]);
    expect(flat.mock.calls).toEqual([
      ["A", "lastTurn"],
      ["B", null],
    ]);
    expect(useAgents.getState().changes.has("B")).toBe(true);

    useChangesOptions.setState({ groupByCommit: false });
    lastTurn.resolve({ status: "ok", data: [] });
    await Promise.all([first, next]);
    await vi.runAllTimersAsync();
    expect(flat.mock.calls.slice(2)).toEqual([["A", null]]);
    expect(useAgents.getState().changes.has("A")).toBe(true);
    expect(useAgents.getState().turnChanges.has("A")).toBe(true);
    expect(useAgents.getState().groupedChanges.has("A")).toBe(true);
  });

  it("re-reads the changes only when the task's own checkout changes", async () => {
    vi.useFakeTimers();
    render(<SessionEditor input={input("A")} />);
    await act(async () => {});
    backend.changesCalls = 0;

    // The watcher reports the main checkout and other tasks' worktrees too.
    act(() => emitLocalIdeEvent({ type: "vcsChanged", root: "/elsewhere" }));
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(backend.changesCalls).toBe(0);

    act(() => emitLocalIdeEvent({ type: "vcsChanged", root: "/project" }));
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(backend.changesCalls).toBe(1);
  });

  it("re-reads a worktree task's changes on the project's events, where its gitdir lives", async () => {
    vi.useFakeTimers();
    useChangesOptions.setState({ groupByCommit: true });
    useAgents.setState({
      tasks: new Map([
        [
          "A",
          {
            ...task("A"),
            isolation: "worktree",
            cwd: "/worktrees/a",
            projectRoot: "/project",
          },
        ],
      ]),
    });
    render(<SessionEditor input={input("A")} />);
    await act(async () => {});
    backend.groupedCalls = 0;

    act(() => emitLocalIdeEvent({ type: "vcsChanged", root: "/elsewhere" }));
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(backend.groupedCalls).toBe(0);

    // A commit in the worktree writes <project>/.git/worktrees/<slug>, so the event is rooted at the project.
    act(() => emitLocalIdeEvent({ type: "vcsChanged", root: "/project" }));
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(backend.groupedCalls).toBe(1);
  });
});

describe("accept changes", () => {
  const worktreeChanges = () => {
    backend.changes = [
      {
        path: "/project/very-long-file-name.ts",
        relPath: "very-long-file-name.ts",
        kind: "modified",
        added: 8,
        removed: 2,
        oldPath: null,
        repo: null,
      },
    ];
    useAgents.setState({
      tasks: new Map([[task("A").id, { ...task("A"), isolation: "worktree", status: "ready" }]]),
    });
  };

  it("keeps phone review actions behind More and confirms before rollback", async () => {
    worktreeChanges();
    backend.confirmAnswer = false;
    const initial = useFormFactor.getState();
    useFormFactor.setState({ formFactor: "phone", touch: true });
    try {
      renderChanges("A");
      await changedFiles();
      const toolbar = within(screen.getByRole("toolbar", { name: "Combined Changes Diff" }));
      expect(toolbar.getByText("+8")).toBeInTheDocument();
      expect(toolbar.queryByRole("button", { name: "Rollback All Changes…" })).toBeNull();
      expect(toolbar.queryByRole("button", { name: "Next File" })).toBeNull();
      fireEvent.click(toolbar.getByRole("button", { name: "More Actions" }));
      expect(screen.getByRole("menuitem", { name: "Accept All Changes…" })).toBeEnabled();
      fireEvent.click(screen.getByRole("menuitem", { name: "Rollback All Changes…" }));
      await waitFor(() => expect(backend.confirmed).toEqual(["Rollback Changes"]));
      expect(backend.rolledBack).toEqual([]);
    } finally {
      act(() => useFormFactor.setState(initial));
    }
  });

  it("copies a worktree task's changes into the checkout after confirming", async () => {
    worktreeChanges();
    renderChanges("A");
    await changedFiles();
    fireEvent.click(screen.getByRole("button", { name: "Accept All Changes…" }));
    expect(backend.confirmed).toEqual(["Accept Changes"]);
    await waitFor(() => expect(backend.accepted).toEqual([["A", ["very-long-file-name.ts"]]]));
  });

  it("does nothing when the confirm dialog is dismissed", async () => {
    worktreeChanges();
    backend.confirmAnswer = false;
    renderChanges("A");
    await changedFiles();
    fireEvent.click(screen.getByRole("button", { name: "Accept All Changes…" }));
    await waitFor(() => expect(backend.confirmed).toEqual(["Accept Changes"]));
    expect(backend.accepted).toEqual([]);
  });

  it("offers no accept action for tasks that run in the checkout", async () => {
    backend.changes = [
      {
        path: "/project/very-long-file-name.ts",
        relPath: "very-long-file-name.ts",
        kind: "modified",
        added: 8,
        removed: 2,
        oldPath: null,
        repo: null,
      },
    ];
    renderChanges("A");
    await changedFiles();
    expect(screen.queryByRole("button", { name: /Accept .* Changes…/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Rollback All Changes…" })).toBeInTheDocument();
  });
});

describe("last turn changes", () => {
  const change = (path: string): AgentChange => ({
    path: `/project/${path}`,
    relPath: path,
    kind: "modified",
    added: 1,
    removed: 0,
    oldPath: null,
    repo: null,
  });

  it("lists and rolls back only what the last turn changed, the session still counting the whole task", async () => {
    backend.changes = [change("a.ts"), change("b.ts")];
    backend.turnChanges = [change("b.ts")];
    useAgents.setState({ tasks: new Map([["A", { ...task("A"), status: "ready" }]]) });
    render(<SessionEditor input={input("A")} />);
    renderChanges("A");
    const pane = await changedFiles();
    expect(await within(pane).findByText("a.ts")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Last Turn" }));
    // Each view has a tree of its own.
    await waitFor(() =>
      expect(within(screen.getByRole("tree", { name: "Changed files" })).queryByText("a.ts")).toBeNull(),
    );
    expect(within(await changedFiles()).getByText("b.ts")).toBeInTheDocument();
    expect(screen.getByText("Since the last turn started")).toBeInTheDocument();
    expect(useChangesOptions.getState().scope).toBe("turn");
    expect(screen.getByRole("button", { name: /2 changed files/ })).toBeInTheDocument();

    // The Changes tab's own action; the session's strip rolls back the whole task's files.
    const changesTab = screen.getByRole("region", { name: "Changes" });
    fireEvent.click(within(changesTab).getByRole("button", { name: "Rollback All Changes…" }));
    await waitFor(() => expect(backend.rolledBack).toEqual([["A", null, "lastTurn"]]));

    backend.turnChanges = [];
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect((await screen.findAllByText("The last turn changed no files")).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("tab", { name: "Whole Task" }));
    expect(await within(await changedFiles()).findByText("a.ts")).toBeInTheDocument();
  });
});

describe("grouped changes", () => {
  const commit = (overrides: Partial<AgentCommit> = {}): AgentCommit => ({
    id: "a".repeat(40),
    shortId: "aaaaaaa",
    summary: "change a",
    message: "change a\n\nbody",
    timeMs: 1,
    parent: "b".repeat(40),
    files: [],
    ...overrides,
  });
  const change = (path: string): AgentChange => ({
    path: `/project/${path}`,
    relPath: path,
    kind: "modified",
    added: 1,
    removed: 1,
    oldPath: null,
    repo: null,
  });
  const worktreeTask = () => {
    useChangesOptions.setState({ groupByCommit: true });
    useAgents.setState({
      tasks: new Map([["A", { ...task("A"), isolation: "worktree" }]]),
    });
  };

  it("puts committed files under their commit and rolls back only the uncommitted ones", async () => {
    backend.grouped = {
      uncommitted: [change("a.ts")],
      commits: [commit({ files: [change("b.ts")] })],
    };
    worktreeTask();
    renderChanges("A");
    const tree = await changedFiles();

    expect(await within(tree).findByText("Uncommitted")).toBeInTheDocument();
    expect(within(tree).getByText("Committed")).toBeInTheDocument();
    expect(within(tree).getByText("aaaaaaa")).toBeInTheDocument();
    expect(within(tree).getByText("change a")).toBeInTheDocument();

    // The commit's files show once it is expanded; selecting one is not a rollback selection.
    const commitRow = within(tree).getByText("change a").closest("[data-row]")!;
    fireEvent.mouseDown(commitRow.querySelector("[data-tree-toggle]")!);
    expect(await within(tree).findByText("b.ts")).toBeInTheDocument();
    fireEvent.mouseDown(within(tree).getByText("b.ts"));
    expect(screen.getByRole("button", { name: "Rollback All Changes…" })).toBeInTheDocument();

    fireEvent.mouseDown(within(tree).getByText("a.ts"));
    expect(screen.getByRole("button", { name: "Rollback Selected Changes…" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Rollback Selected Changes…" }));
    await waitFor(() => expect(backend.confirmed).toEqual(["Rollback Changes"]));
    expect(backend.rolledBack).toEqual([["A", ["a.ts"], "group"]]);
  });

  it("shows every file's diff beside the tree, the same file once per commit, and follows the tree", async () => {
    backend.grouped = {
      uncommitted: [change("a.ts")],
      commits: [commit({ files: [change("a.ts"), change("b.ts")] })],
    };
    worktreeTask();
    // Room to scroll, so a reveal isn't clamped to the top.
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(5000);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(400);
    renderChanges("A");
    const tree = await changedFiles();
    const blocks = () => [...document.querySelectorAll<HTMLElement>("[data-combined-block]")];
    await waitFor(() =>
      expect(blocks().map((b) => b.dataset.combinedBlock)).toEqual(["/project/a.ts", "/project/a.ts", "/project/b.ts"]),
    );
    // A commit's file names its commit.
    expect(blocks()[0]!.textContent).not.toContain("aaaaaaa");
    expect(blocks()[1]!.textContent).toContain("aaaaaaa");
    const scroller = document.querySelector<HTMLElement>("[data-combined-scroll]")!;
    const scrollTo = vi.spyOn(scroller, "scrollTo");
    const second = Number.parseFloat(scroller.querySelector<HTMLElement>('[data-index="1"]')!.style.top);
    fireEvent.mouseDown(within(tree).getByText("change a"));
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ top: second }));
  });

  it("counts only uncommitted files in the header and the tray", async () => {
    backend.grouped = {
      uncommitted: [change("a.ts")],
      commits: [commit({ files: [change("b.ts"), change("c.ts")] })],
    };
    worktreeTask();
    render(<SessionEditor input={input("A")} />);
    expect(await screen.findByRole("button", { name: /1 commit/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /1 changed file/ })).toBeInTheDocument();
  });

  it("puts the files of a task across nested repositories under a row per repository", async () => {
    const inRepo = (repo: string, rel: string): AgentChange => ({
      ...change(rel),
      path: `/${repo}/${rel.slice(rel.indexOf("/") + 1)}`,
      repo: `/${repo}`,
    });
    backend.changes = [inRepo("api", "api/src/a.ts"), inRepo("api", "api/b.ts"), inRepo("web", "web/c.ts")];
    useAgents.setState({ tasks: new Map([["A", task("A")]]) });
    renderChanges("A");
    const pane = await changedFiles();

    await within(pane).findByText("a.ts");
    // Open from the start, each repository leads its files, which show their folder as the agent names it.
    const rows = [...pane.querySelectorAll("[data-row]")].map((r) => r.textContent);
    expect(rows).toEqual(["api2 files+2 −2", "a.tsapi/src+1 −1", "b.tsapi+1 −1", "web1 file+1 −1", "c.tsweb+1 −1"]);
    expect(within(pane).getByTitle("/api")).toBeInTheDocument();

    fireEvent.mouseDown(within(pane).getByText("c.ts"));
    fireEvent.click(screen.getByRole("button", { name: "Rollback Selected Changes…" }));
    await waitFor(() => expect(backend.rolledBack).toEqual([["A", ["web/c.ts"], "sinceStart"]]));
  });

  it("lists a task's files without repository rows when they are all in one", async () => {
    backend.changes = [
      { ...change("a.ts"), repo: "/project" },
      { ...change("b.ts"), repo: "/project" },
    ];
    useAgents.setState({ tasks: new Map([["A", task("A")]]) });
    renderChanges("A");
    const pane = await changedFiles();
    expect(await within(pane).findByText("a.ts")).toBeInTheDocument();
    expect(within(pane).queryByText("project")).toBeNull();
    // A file at the top of the project names no folder.
    expect([...pane.querySelectorAll("[data-row]")].map((r) => r.textContent)).toEqual(["a.ts+1 −1", "b.ts+1 −1"]);
  });

  it("accepts the task's committed work too, not only the uncommitted files", async () => {
    backend.grouped = {
      uncommitted: [],
      commits: [commit({ files: [change("b.ts")] })],
    };
    backend.changes = [change("b.ts")];
    worktreeTask();
    useAgents.setState({
      tasks: new Map([["A", { ...task("A"), isolation: "worktree", status: "ready" }]]),
    });
    renderChanges("A");
    await within(await changedFiles()).findByText("Committed");

    const accept = screen.getByRole("button", { name: "Accept All Changes…" });
    expect(accept).toBeEnabled();
    fireEvent.click(accept);
    await waitFor(() => expect(backend.accepted).toEqual([["A", ["b.ts"]]]));
  });
});

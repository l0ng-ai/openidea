import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent, AgentStatus, AgentTask } from "@/bindings";
import { useProject } from "@/platform/project";
import { useActiveWorkspace } from "@/platform/phoneWorkspace";
import { connect, disconnect, markVisible, setTasksUnread, useAgents } from "./store";
import { activateTaskWindows, moveTaskToWindow } from "./taskWindows";

const backend = vi.hoisted(() => ({
  emit: (_event: AgentEvent) => {},
  activated: () => {},
  focusChanged: undefined as ((event: { payload: boolean }) => void) | undefined,
  tasks: [] as AgentTask[],
  during: [] as AgentEvent[],
  notify: vi.fn(),
  expire: vi.fn(),
  markRead: vi.fn(async (_task: string) => ({ status: "ok" as const, data: null })),
  markUnread: vi.fn(async (_task: string) => ({ status: "ok" as const, data: null })),
}));

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = () => {};
  },
}));

vi.mock("@tauri-apps/api/webviewWindow", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/webviewWindow")>()),
  getCurrentWebviewWindow: () => ({
    label: "main",
    listen: async (event: string, handler: () => void) => {
      if (event === "ide://application-activated") backend.activated = handler;
      return () => {};
    },
  }),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main", listen: async () => () => {} }),
  getAllWindows: async () => [],
  Window: {
    getByLabel: async () => ({
      isFocused: async () => false,
      once: async () => () => {},
      onFocusChanged: async (cb: typeof backend.focusChanged) => {
        backend.focusChanged = cb;
        return async () => {};
      },
    }),
  },
}));

vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  const ok = async <T>(data: T) => ({ status: "ok" as const, data });
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      agentSubscribe: (channel: { onmessage: (event: AgentEvent) => void }) => {
        backend.emit = (event) => channel.onmessage(event);
        backend.during.forEach(backend.emit);
        return ok(backend.tasks);
      },
      agentProviders: () => ok([]),
      agentSwarmList: () => ok([]),
      agentOrganize: () => ok([true, 0, { groups: [], groupOf: {}, pinned: [], order: {} }]),
      agentReconcileInterrupted: () =>
        ok({ instanceId: "inst", firstReconcile: false, autoResumed: [], interrupted: [] }),
      agentMarkRead: backend.markRead,
      agentMarkUnread: backend.markUnread,
      windowRequestAttention: () => ok(null),
      windowFlashTaskbar: () => ok(null),
    },
  };
});

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({
    closeInput: async () => {},
    openTabs: () => [],
    activeInput: () => null,
    openInWindow: async () => "editor-main-3",
  }),
  notifications: () => ({ notify: backend.notify, expire: backend.expire }),
}));

const task = (id: string, status: AgentStatus, unread = false) =>
  ({ id, title: id, status, unread, provider: "claude", config: [], commands: [], queue: [] }) as unknown as AgentTask;
const status = (id: string, s: AgentStatus, u = false) => backend.emit({ type: "task", task: task(id, s, u) });
const attention = (id: string, reason: "input" | "finished" | "failed" = "input"): AgentEvent => ({
  type: "attention",
  task: id,
  eventId: `${id}:${reason}`,
  reason,
});
/** What the backend sends for a permission request the user must answer. */
const ask = (id: string) => {
  status(id, "needsInput");
  backend.emit(attention(id));
};

beforeEach(async () => {
  useActiveWorkspace.setState({ current: null, previous: null, viewingTask: null, target: null });
  useProject.setState({ project: { root: "/project", name: "project", trusted: true }, settings: null } as never);
  backend.tasks = [task("one", "running"), task("two", "running")];
  backend.during = [];
  backend.focusChanged = undefined;
  await connect();
  vi.clearAllMocks();
});

afterEach(() => {
  disconnect();
  vi.restoreAllMocks();
});

it("closes the popup of a request once it is answered from elsewhere", () => {
  ask("one");
  expect(backend.notify).toHaveBeenCalledWith(expect.objectContaining({ key: "agent:one", sticky: true }));
  expect(backend.expire).not.toHaveBeenCalled();
  status("one", "running");
  expect(backend.expire).toHaveBeenCalledExactlyOnceWith("agent:one");
});

it("closes the popup when the conversation is opened or marked read", () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  ask("one");
  const hide = markVisible("one");
  expect(backend.expire).toHaveBeenCalledExactlyOnceWith("agent:one");
  hide();
  backend.emit(attention("two", "finished"));
  setTasksUnread(["two"], false);
  expect(backend.expire).toHaveBeenLastCalledWith("agent:two");
});

it("keeps the popup of a finished turn when only the status changes", () => {
  ask("one");
  backend.emit(attention("one", "finished"));
  status("one", "ready");
  expect(backend.expire).not.toHaveBeenCalled();
});

async function withDetached(id: string, run: () => void) {
  const stop = activateTaskWindows();
  try {
    expect(await moveTaskToWindow(id)).toBe(true);
    await vi.waitFor(() => expect(backend.focusChanged).toBeDefined());
    run();
  } finally {
    stop();
  }
}

it("expires the popup and syncs host read state when focusing a detached window", async () => {
  await withDetached("one", () => {
    status("one", "failed", true);
    backend.emit(attention("one", "failed"));
    expect(backend.notify).toHaveBeenCalledWith(expect.objectContaining({ key: "agent:one", sticky: true }));
    backend.focusChanged?.({ payload: true });
    const afterFocus = [backend.expire.mock.calls.length, backend.markRead.mock.calls.length];
    status("one", "failed", false);
    expect(useAgents.getState().unread.has("one")).toBe(false);
    expect(backend.expire).toHaveBeenCalledExactlyOnceWith("agent:one");
    expect(backend.markRead).toHaveBeenCalledExactlyOnceWith("one");
    expect(afterFocus).toEqual([1, 1]);
    expect(backend.markUnread).not.toHaveBeenCalled();
  });
});

it("stays idempotent on already-read focus and host broadcast before focus", async () => {
  await withDetached("one", () => {
    const unread = useAgents.getState().unread;
    backend.focusChanged?.({ payload: true });
    expect(useAgents.getState().unread).toBe(unread);
    expect(backend.expire).not.toHaveBeenCalled();
    backend.focusChanged?.({ payload: false });
    status("one", "failed", true);
    backend.emit(attention("one", "failed"));
    status("one", "failed", false);
    expect(backend.expire).toHaveBeenCalledExactlyOnceWith("agent:one");
    backend.focusChanged?.({ payload: true });
    expect(backend.expire).toHaveBeenCalledOnce();
    expect(backend.markRead).not.toHaveBeenCalled();
  });
});

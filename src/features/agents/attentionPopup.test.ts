import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent, AgentStatus, AgentTask } from "@/bindings";
import { useProject } from "@/platform/project";
import { useActiveWorkspace } from "@/platform/phoneWorkspace";
import { connect, disconnect, markVisible, setTasksUnread } from "./store";

const backend = vi.hoisted(() => ({
  emit: (_event: AgentEvent) => {},
  activated: () => {},
  tasks: [] as AgentTask[],
  during: [] as AgentEvent[],
  notify: vi.fn(),
  expire: vi.fn(),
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
      agentMarkRead: () => ok(null),
      agentMarkUnread: () => ok(null),
      windowRequestAttention: () => ok(null),
      windowFlashTaskbar: () => ok(null),
    },
  };
});

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ closeInput: async () => {}, openTabs: () => [], activeInput: () => null }),
  notifications: () => ({ notify: backend.notify, expire: backend.expire }),
}));

const task = (id: string, status: AgentStatus) =>
  ({ id, title: id, status, provider: "claude", config: [], commands: [], queue: [] }) as unknown as AgentTask;
const status = (id: string, value: AgentStatus) => backend.emit({ type: "task", task: task(id, value) });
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

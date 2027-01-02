import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent, AgentStatus, AgentTask } from "@/bindings";
import { useProject } from "@/platform/project";
import { useActiveWorkspace } from "@/platform/phoneWorkspace";
import { holdTaskbarFlash, releaseTaskbarFlash } from "@/workbench/taskbarFlash";
import { connect, disconnect, markVisible, runQuietly } from "./store";
import { watchTaskbarFlash } from "./taskbarFlash";

const backend = vi.hoisted(() => ({
  emit: (_event: AgentEvent) => {},
  activated: () => {},
  tasks: [] as AgentTask[],
  during: [] as AgentEvent[],
  request: vi.fn(),
  flash: vi.fn(),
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
      windowRequestAttention: async () => backend.request() ?? ok(null),
      windowFlashTaskbar: (flash: boolean) => {
        backend.flash(flash);
        return ok(null);
      },
    },
  };
});

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ closeInput: async () => {}, openTabs: () => [], activeInput: () => null }),
  notifications: () => ({ notify: vi.fn(), expire: vi.fn() }),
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
const setting = (value?: boolean) =>
  useProject.setState({
    settings: { notifications: value === undefined ? {} : { flashTaskbarOnAgentRequest: value } } as never,
  });

let unwatch = () => {};
beforeAll(() => {
  unwatch = watchTaskbarFlash();
});
afterAll(() => unwatch());

beforeEach(async () => {
  useActiveWorkspace.setState({ current: null, previous: null, viewingTask: null, target: null });
  useProject.setState({ project: { root: "/project", name: "project", trusted: true } } as never);
  setting();
  backend.tasks = [task("one", "running"), task("two", "running")];
  backend.during = [];
  await connect();
  vi.clearAllMocks();
});

afterEach(() => {
  disconnect();
  releaseTaskbarFlash("agent");
  releaseTaskbarFlash("breakpoint");
  vi.restoreAllMocks();
});

it("asks for attention when a request arrives, with settings that lack the key", () => {
  ask("one");
  expect(backend.request).toHaveBeenCalledTimes(1);
  expect(backend.flash).not.toHaveBeenCalled();
});

it("does not ask when a turn finishes or fails", () => {
  backend.emit(attention("one", "finished"));
  backend.emit(attention("one", "failed"));
  expect(backend.request).not.toHaveBeenCalled();
});

it("does not ask while the conversation is on screen in the focused window", () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const hide = markVisible("one");
  ask("one");
  hide();
  expect(backend.request).not.toHaveBeenCalled();
});

// Answered and declined requests let the turn run on; a cancelled or crashed one ends it.
it.each<AgentStatus>(["running", "ready", "failed", "archived"])("stops once the session is %s", (next) => {
  ask("one");
  status("one", next);
  expect(backend.flash.mock.calls).toEqual([[false]]);
  status("one", "ready");
  expect(backend.flash).toHaveBeenCalledTimes(1);
});

it("stops when the waiting session is deleted or the project closes", () => {
  ask("one");
  backend.emit({ type: "removed", id: "one" });
  expect(backend.flash.mock.calls).toEqual([[false]]);
  ask("two");
  disconnect();
  expect(backend.flash).toHaveBeenCalledTimes(2);
});

it("keeps flashing until no session waits, and asks again for each request", () => {
  ask("one");
  ask("two");
  ask("two");
  expect(backend.request).toHaveBeenCalledTimes(3);
  status("one", "running");
  // One of the two requests of "two" was answered: the session still waits.
  status("two", "needsInput");
  expect(backend.flash).not.toHaveBeenCalled();
  status("two", "running");
  expect(backend.flash.mock.calls).toEqual([[false]]);
});

it("ignores a request answered before the task list loaded", async () => {
  disconnect();
  backend.tasks = [task("one", "running")];
  backend.during = [attention("one")];
  await connect();
  expect(backend.request).not.toHaveBeenCalled();
});

it("ignores internal turns", () => {
  const done = runQuietly("one");
  ask("one");
  done();
  expect(backend.request).not.toHaveBeenCalled();
});

it("does nothing with the setting off, and stops when it is turned off", () => {
  setting(false);
  ask("one");
  expect(backend.request).not.toHaveBeenCalled();
  setting(true);
  // Turning it on does not flash for a request that came before.
  expect(backend.request).not.toHaveBeenCalled();
  ask("one");
  expect(backend.request).toHaveBeenCalledTimes(1);
  setting(false);
  expect(backend.flash.mock.calls).toEqual([[false]]);
});

it("stops when an OpenIDEA window is focused", () => {
  ask("one");
  backend.activated();
  expect(backend.flash.mock.calls).toEqual([[false]]);
  backend.activated();
  status("one", "running");
  expect(backend.flash).toHaveBeenCalledTimes(1);
});

it("holds nothing after a failed request", async () => {
  backend.request.mockRejectedValueOnce(new Error("no window"));
  ask("one");
  await new Promise((resolve) => setTimeout(resolve));
  status("one", "running");
  expect(backend.flash).not.toHaveBeenCalled();
});

it("leaves a breakpoint's flash alone, and the other way round", () => {
  holdTaskbarFlash("breakpoint", async () => {});
  ask("one");
  // The breakpoint's stronger flash is not replaced.
  expect(backend.request).not.toHaveBeenCalled();
  status("one", "running");
  expect(backend.flash).not.toHaveBeenCalled();
  releaseTaskbarFlash("breakpoint");
  expect(backend.flash.mock.calls).toEqual([[false]]);

  ask("two");
  holdTaskbarFlash("breakpoint", async () => {});
  releaseTaskbarFlash("breakpoint");
  expect(backend.flash).toHaveBeenCalledTimes(1);
  status("two", "running");
  expect(backend.flash).toHaveBeenCalledTimes(2);
});

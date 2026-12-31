import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listeners = new Map<string, (e: { payload: unknown }) => void>();
const emitted: Array<{ to: string; event: string; payload: unknown }> = [];
const closeHandlers: Array<() => Promise<void>> = [];
const windowLabel = { value: "main" };
const TASKS = "openidea://settings/tasks";
const CANCEL_TASK = "openidea://settings/cancel-task";

vi.mock("@tauri-apps/api/event", () => ({
  emitTo: (to: string, event: string, payload: unknown) => {
    emitted.push({ to, event, payload });
    return Promise.resolve();
  },
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    get label() {
      return windowLabel.value;
    },
    listen: (event: string, cb: (e: { payload: unknown }) => void) => {
      listeners.set(event, cb);
      return Promise.resolve(() => listeners.delete(event));
    },
    onCloseRequested: (cb: () => Promise<void>) => {
      closeHandlers.push(cb);
      return Promise.resolve(() => closeHandlers.splice(closeHandlers.indexOf(cb), 1));
    },
  }),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, call: () => Promise.resolve(null) };
});

import { cancelTask, upsertTask, useTasks, type MirroredTask } from "@/workbench/tasks";
import {
  forwardActionToParent,
  installPythonVenvListener,
  installSettingsHost,
  installTaskForwarder,
  notifySettingsPythonVenvCreated,
} from "../window/bridge";

const sentTasks = () => emitted.filter((e) => e.event === TASKS).map((e) => e.payload as MirroredTask[]);
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe("settings window background tasks", () => {
  beforeEach(() => {
    listeners.clear();
    emitted.length = 0;
    closeHandlers.length = 0;
    useTasks.setState({ tasks: [], indexing: null });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends the settings window's tasks to its project window, a few times a second", async () => {
    vi.useFakeTimers();
    windowLabel.value = "settings-main";
    const off = installTaskForwarder("main");
    try {
      // A window reopened under the same label clears what the last one left.
      expect(sentTasks()).toEqual([[]]);
      const cancel = vi.fn();
      upsertTask({
        id: "tools:java-analyzer",
        title: "Installing java-analyzer",
        message: null,
        fraction: null,
        done: false,
        cancel,
      });
      upsertTask({
        id: "tools:java-analyzer",
        title: "Installing java-analyzer",
        message: "Downloaded 0.6 of 9.7 MB",
        fraction: 0.06,
        done: false,
        cancel,
      });
      expect(sentTasks()).toHaveLength(1);
      vi.advanceTimersByTime(100);
      expect(sentTasks().at(-1)).toEqual([
        expect.objectContaining({
          id: "tools:java-analyzer",
          title: "Installing java-analyzer",
          message: "Downloaded 0.6 of 9.7 MB",
          fraction: 0.06,
          done: false,
          cancellable: true,
        }),
      ]);

      listeners.get(CANCEL_TASK)!({ payload: "tools:java-analyzer" });
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      off();
    }
  });

  it("tells the project window before the settings window closes", async () => {
    windowLabel.value = "settings-main";
    const off = installTaskForwarder("main");
    try {
      upsertTask({ id: "jdk", title: "Downloading JDK", message: null, fraction: 0.5, done: false });
      await tick();
      emitted.length = 0;
      await closeHandlers[0]!();
      expect(sentTasks()).toEqual([[]]);
    } finally {
      off();
    }
  });

  it("shows the forwarded tasks in the status bar's list and forwards Cancel back", () => {
    windowLabel.value = "main";
    const off = installSettingsHost();
    try {
      upsertTask({ id: "tools:java-analyzer", title: "Installing here", message: null, fraction: null, done: false });
      const forwarded: MirroredTask = {
        id: "tools:java-analyzer",
        title: "Installing java-analyzer",
        message: "Downloaded 0.6 of 9.7 MB",
        fraction: 0.06,
        done: false,
        cancellable: true,
      };
      listeners.get(TASKS)!({ payload: [forwarded] });
      const tasks = useTasks.getState().tasks;
      expect(tasks.map((t) => t.id)).toEqual(["tools:java-analyzer", "settings-main:tools:java-analyzer"]);
      expect(tasks[1]).toMatchObject({ title: "Installing java-analyzer", fraction: 0.06, done: false });
      const startedAt = tasks[1]!.startedAt;

      cancelTask("settings-main:tools:java-analyzer");
      expect(emitted.filter((e) => e.event === CANCEL_TASK)).toEqual([
        { to: "settings-main", event: CANCEL_TASK, payload: "tools:java-analyzer" },
      ]);

      listeners.get(TASKS)!({ payload: [{ ...forwarded, fraction: 0.5, cancelling: true, cancellable: false }] });
      expect(useTasks.getState().tasks[1]).toMatchObject({ fraction: 0.5, cancelling: true, startedAt });

      // The settings window's list no longer has it: it ended there.
      listeners.get(TASKS)!({ payload: [] });
      expect(useTasks.getState().tasks.map((t) => t.id)).toEqual(["tools:java-analyzer"]);
    } finally {
      off();
    }
  });

  it("drops the forwarded tasks when the project window stops hosting", () => {
    windowLabel.value = "main";
    const off = installSettingsHost();
    listeners.get(TASKS)!({
      payload: [
        { id: "jdk", title: "Downloading JDK", message: null, fraction: null, done: false, cancellable: false },
      ],
    });
    expect(useTasks.getState().tasks).toHaveLength(1);
    off();
    expect(useTasks.getState().tasks).toHaveLength(0);
  });

  it("forwards python.createVenv to the parent window, survives Settings close, and relays created environments back", async () => {
    windowLabel.value = "settings-main";
    const arg = {
      tool: "venv",
      base: "/usr/bin/python3",
      location: "/project/.venv",
      installPackages: false,
      inheritPackages: false,
      root: "/project",
      assignScope: "project",
    };
    expect(forwardActionToParent("python.createVenv", arg)).toBe(true);
    expect(emitted).toContainEqual({
      to: "main",
      event: "openidea://settings/exec",
      payload: { id: "python.createVenv", arg },
    });

    // A background creation task owned by the project window survives when the settings window closes (TASKS: []).
    windowLabel.value = "main";
    const offHost = installSettingsHost();
    try {
      upsertTask({
        id: "python-venv:1",
        title: "Creating environment",
        message: "/project/.venv",
        fraction: null,
        done: false,
      });
      listeners.get(TASKS)!({ payload: [] });
      expect(useTasks.getState().tasks.map((t) => t.id)).toEqual(["python-venv:1"]);
    } finally {
      offHost();
    }

    const received = vi.fn();
    windowLabel.value = "settings-main";
    const off = installPythonVenvListener(received);
    await tick();
    windowLabel.value = "main";
    expect(forwardActionToParent("python.createVenv", arg)).toBe(false);
    const payload = {
      sdk: {
        path: "/project/.venv/bin/python",
        name: "Python 3.12 (.venv)",
        version: "3.12.0",
        source: "venv",
        home: "/project/.venv",
        extra: null,
      },
      root: "/project",
      savedGlobalList: true,
      savedInterpreterScope: "project" as const,
      updatedProjectInterpreter: true,
    };
    notifySettingsPythonVenvCreated(payload);
    const sent = emitted.find((e) => e.event === "openidea://settings/python-venv-created");
    expect(sent).toEqual({ to: "settings-main", event: "openidea://settings/python-venv-created", payload });
    listeners.get("openidea://settings/python-venv-created")!({ payload });
    expect(received).toHaveBeenCalledWith(payload);
    off();
  });
});

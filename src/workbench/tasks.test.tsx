import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";

const cancelTaskCommand = vi.hoisted(() => vi.fn(async (_id: number) => true));
const indexSetPaused = vi.hoisted(() => vi.fn(async () => ({ status: "ok", data: null })));
const activeTasksCommand = vi.hoisted(() => vi.fn(async () => [] as unknown[]));
const isTauriMock = vi.hoisted(() => vi.fn(() => false));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: isTauriMock,
    commands: { ...actual.commands, indexSetPaused, cancelTask: cancelTaskCommand, activeTasks: activeTasksCommand },
  };
});

const { emitLocalIdeEvent, isCancelled } = await import("@/platform/ipc");
const { cancelTask, installTaskEvents, queueTask, setIndexing, upsertTask, useTasks } = await import("./tasks");
const { BackgroundTasksHost, TaskStatus } = await import("./StatusBar");

const task = (id: string) => useTasks.getState().tasks.find((t) => t.id === id);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

afterEach(() => {
  useTasks.setState({ tasks: [], indexing: null });
  useProject.setState({ project: null, lightEdit: false });
  useRemote.setState({ session: null, lost: null });
  isTauriMock.mockReturnValue(false);
  activeTasksCommand.mockResolvedValue([]);
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("task queues", () => {
  it("runs one task at a time; the others wait, listed as queued", async () => {
    const first = deferred();
    const started: string[] = [];
    const a = queueTask("q1", { id: "a", title: "A" }, async () => {
      started.push("a");
      upsertTask({ id: "a", title: "A", message: null, fraction: null, done: false });
      await first.promise;
      return "a";
    });
    const b = queueTask("q1", { id: "b", title: "B" }, async () => {
      started.push("b");
      return "b";
    });
    expect(started).toEqual(["a"]);
    expect(task("b")).toMatchObject({ queued: true, message: "Waiting for other tasks" });
    first.resolve();
    await expect(a).resolves.toBe("a");
    await expect(b).resolves.toBe("b");
    expect(started).toEqual(["a", "b"]);
  });

  it("cancelling a queued task drops it at once: its work never starts and its caller sees a cancellation", async () => {
    const first = deferred();
    const work = vi.fn(async () => "never");
    const running = queueTask("q2", { id: "run", title: "Running" }, () => first.promise);
    const queued = queueTask("q2", { id: "wait", title: "Waiting" }, work);
    const next = queueTask("q2", { id: "next", title: "Next" }, async () => "next");

    cancelTask("wait");
    await expect(queued).rejects.toSatisfy(isCancelled);
    expect(task("wait")).toBeUndefined();

    first.resolve();
    await running;
    await expect(next).resolves.toBe("next");
    expect(work).not.toHaveBeenCalled();
  });

  it("the queue's Cancel is gone once the work starts (the work brings its own)", async () => {
    const first = deferred();
    const second = deferred();
    void queueTask("q3", { id: "x", title: "X" }, () => first.promise);
    const y = queueTask("q3", { id: "y", title: "Y" }, () => second.promise);
    first.resolve();
    await vi.waitFor(() => expect(task("y")?.queued).toBe(false));
    expect(task("y")?.cancel).toBeUndefined();
    second.resolve();
    await y;
  });
});

describe("progress events", () => {
  it("draws a shown task's progress a few times a second, and its end at once", () => {
    vi.useFakeTimers();
    const uninstall = installTaskEvents();
    const progress = (step: number, done = false) =>
      emitLocalIdeEvent({
        type: "task",
        id: 7,
        title: "Indexing",
        message: `${step}`,
        fraction: null,
        done,
        cancellable: false,
      });
    const shown = () => useTasks.getState().tasks.find((t) => t.id === 7)?.message;
    progress(0);
    vi.advanceTimersByTime(500);
    expect(shown()).toBe("0");

    const drawn = vi.fn();
    const stop = useTasks.subscribe(drawn);
    for (let step = 1; step <= 100; step++) {
      progress(step);
      vi.advanceTimersByTime(10);
    }
    vi.advanceTimersByTime(150);
    expect(shown()).toBe("100");
    expect(drawn.mock.calls.length).toBeLessThanOrEqual(8);

    progress(101);
    progress(102, true);
    const ended = () => useTasks.getState().tasks.find((t) => t.id === 7);
    expect(ended()).toMatchObject({ message: "102", done: true });
    vi.advanceTimersByTime(150);
    expect(ended()?.message ?? "102").toBe("102");
    stop();
    uninstall();
  });
});

describe("remote task lifetime", () => {
  it.each(["disconnect", "replace"])("clears server tasks on %s", (transition) => {
    vi.useFakeTimers();
    const session = {
      host: "Ubuntu",
      root: "/project",
      os: "linux",
      target: { kind: "wsl" as const, distro: "Ubuntu" },
      commands: [],
    };
    useRemote.setState({ session });
    const uninstall = installTaskEvents();
    try {
      const backendTask = {
        type: "task" as const,
        title: "Find References",
        message: null,
        fraction: null,
        done: false,
        cancellable: false,
      };
      upsertTask({ ...backendTask, id: "client-task" });
      upsertTask({ ...backendTask, id: "plugin:7", title: "Plugin work" });
      emitLocalIdeEvent({ ...backendTask, id: 1 });
      vi.advanceTimersByTime(500);
      expect(useTasks.getState().tasks.map((t) => t.id)).toEqual(["client-task", "plugin:7", 1]);
      emitLocalIdeEvent({ ...backendTask, id: 2 });
      setIndexing(true, 1, 1);

      useRemote.setState(transition === "disconnect" ? { lost: session.host } : { session: { ...session } });
      vi.advanceTimersByTime(500);
      expect(useTasks.getState().tasks.map((t) => t.id)).toEqual(["client-task"]);
      expect(useTasks.getState().indexing).toBeNull();

      useRemote.setState({ session: { ...session }, lost: null });
      emitLocalIdeEvent({ ...backendTask, id: 1, title: "New backend task" });
      vi.advanceTimersByTime(500);
      expect(useTasks.getState().tasks.map((t) => t.id)).toEqual(["client-task", 1]);
    } finally {
      uninstall();
    }
  });

  it("clears project indexing state when closing a project without a trailing backend event", () => {
    useProject.setState({ project: { name: "a", root: "/a", trusted: true, isGit: false, settings: {} } as never });
    const uninstall = installTaskEvents();
    try {
      upsertTask({ id: "tools:gopls", title: "Installing gopls", message: null, fraction: null, done: false });
      setIndexing(true, 12, 34);
      expect(useTasks.getState().indexing).toEqual({ files: 12, symbols: 34 });
      expect(useTasks.getState().tasks.map((t) => t.id)).toEqual(["tools:gopls", "indexing"]);

      useProject.setState({ project: null });
      expect(useTasks.getState().indexing).toBeNull();
      expect(useTasks.getState().tasks.map((t) => t.id)).toEqual(["tools:gopls"]);
    } finally {
      uninstall();
    }
  });
});

describe("cancelling", () => {
  it.each([false, true])("keeps a replacement task when the old completion arrives (delayed: %s)", (delayed) => {
    vi.useFakeTimers();
    const uninstall = installTaskEvents();
    const base = {
      type: "task" as const,
      title: "Finding references",
      message: null,
      fraction: null,
      cancellable: false,
    };
    emitLocalIdeEvent({ ...base, id: 51, done: false });
    if (delayed) vi.advanceTimersByTime(600);
    emitLocalIdeEvent({ ...base, id: 52, done: false });
    emitLocalIdeEvent({ ...base, id: 51, done: true });
    vi.advanceTimersByTime(600);
    expect(useTasks.getState().tasks.map((t) => t.id)).toEqual([52]);
    emitLocalIdeEvent({ ...base, id: 52, done: true });
    emitLocalIdeEvent({ ...base, id: 52, done: true });
    vi.advanceTimersByTime(600);
    expect(useTasks.getState().tasks).toEqual([]);
    uninstall();
  });

  it("shows Cancelling… until the task ends, then removes it without the finished bar", () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    upsertTask({ id: "sync", title: "Syncing", message: "Resolving", fraction: 0.3, done: false, cancel });
    cancelTask("sync");
    cancelTask("sync");
    expect(cancel).toHaveBeenCalledOnce();
    expect(task("sync")).toMatchObject({ cancelling: true, message: "Cancelling…" });
    upsertTask({ id: "sync", title: "Syncing", message: "Downloading", fraction: 0.4, done: false, cancel });
    expect(task("sync")?.message).toBe("Cancelling…");
    upsertTask({ id: "sync", title: "Syncing", message: null, fraction: 1, done: true });
    expect(task("sync")).toBeUndefined();
  });

  it("the popup's cancel buttons: working, Cancelling…, and disabled with the reason", () => {
    const cancel = vi.fn();
    upsertTask({ id: "dl", title: "Downloading JDK 25", message: null, fraction: null, done: false, cancel });
    upsertTask({
      id: "inst",
      title: "Installing update",
      message: null,
      fraction: null,
      done: false,
      uncancellable: "This step can't be cancelled",
    });
    render(
      <>
        <TaskStatus />
        <BackgroundTasksHost />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Background tasks/ }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel Downloading JDK 25" }));
    expect(cancel).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Cancelling…" })).toBeDisabled();
    const off = screen.getByRole("button", { name: "This step can't be cancelled" });
    expect(off).toBeDisabled();
    expect(off.parentElement).toHaveAttribute("data-tooltip", "This step can't be cancelled");
  });

  it("cancelling the last task from the popup closes it", () => {
    const cancel = vi.fn(() => upsertTask({ id: "dl", title: "Installing", message: null, fraction: 1, done: true }));
    upsertTask({ id: "dl", title: "Installing", message: null, fraction: null, done: false, cancel });
    render(
      <>
        <TaskStatus />
        <BackgroundTasksHost />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Background tasks/ }));
    expect(screen.getByRole("dialog", { name: "Background tasks" })).toBeVisible();
    act(() => fireEvent.click(screen.getByRole("button", { name: "Cancel Installing" })));
    expect(useTasks.getState().tasks).toEqual([]);
    expect(screen.queryByRole("dialog", { name: "Background tasks" })).toBeNull();
    expect(screen.queryByText("No background tasks")).toBeNull();
  });

  it("indexing says why it can't be stopped", () => {
    setIndexing(true, 10, 20);
    expect(task("indexing")).toMatchObject({ uncancellable: expect.any(String) });
    expect(task("indexing")?.cancel).toBeUndefined();
  });

  it("merges backend Indexing task events with indexState into a single Background Tasks row", () => {
    vi.useFakeTimers();
    const uninstall = installTaskEvents();
    try {
      emitLocalIdeEvent({ type: "indexState", indexing: true, files: 1000, symbols: 5000 });
      emitLocalIdeEvent({
        type: "task",
        id: 77,
        title: "Indexing",
        message: "Scanning files…",
        fraction: null,
        done: false,
        cancellable: false,
      });
      vi.advanceTimersByTime(600);
      expect(useTasks.getState().tasks).toHaveLength(1);
      expect(task("indexing")).toMatchObject({
        title: "Indexing",
        message: "Scanning files…",
        uncancellable: "Code insight needs the index; it can't be stopped",
      });

      emitLocalIdeEvent({
        type: "task",
        id: 77,
        title: "Indexing",
        message: "50 / 100 files",
        fraction: 0.5,
        done: false,
        cancellable: false,
      });
      emitLocalIdeEvent({ type: "indexState", indexing: true, files: 1050, symbols: 5200 });
      expect(useTasks.getState().tasks).toHaveLength(1);
      expect(task("indexing")).toMatchObject({
        message: "50 / 100 files",
        fraction: 0.5,
      });

      emitLocalIdeEvent({
        type: "task",
        id: 77,
        title: "Indexing",
        message: null,
        fraction: 1,
        done: true,
        cancellable: false,
      });
      emitLocalIdeEvent({ type: "indexState", indexing: false, files: 1050, symbols: 5200 });
      expect(useTasks.getState().indexing).toBeNull();
      vi.advanceTimersByTime(600);
      expect(useTasks.getState().tasks).toEqual([]);
    } finally {
      uninstall();
    }
  });

  it.each([false, true])("removes a cancelled language server Indexing task (concurrent index: %s)", (concurrent) => {
    vi.useFakeTimers();
    const uninstall = installTaskEvents();
    try {
      if (concurrent) {
        emitLocalIdeEvent({ type: "indexState", indexing: true, files: 10, symbols: 20 });
        emitLocalIdeEvent({
          type: "task",
          id: 79,
          title: "Indexing",
          message: "Scanning files…",
          fraction: 0.5,
          done: false,
          cancellable: false,
        });
      }
      const base = { type: "task" as const, id: 78, title: "Indexing", message: null, fraction: 1 };
      emitLocalIdeEvent({ ...base, done: false, cancellable: true });
      vi.advanceTimersByTime(600);
      cancelTask(78);
      expect(cancelTaskCommand).toHaveBeenCalledWith(78);
      emitLocalIdeEvent({ ...base, done: false, cancellable: false });
      emitLocalIdeEvent({ ...base, done: true, cancellable: false });
      expect(useTasks.getState().tasks.map((t) => t.id)).toEqual(concurrent ? ["indexing"] : []);
      if (concurrent)
        expect(task("indexing")).toMatchObject({ message: "Scanning files…", fraction: 0.5, done: false });
    } finally {
      uninstall();
    }
  });

  it("backend tasks: cancellable ones cancel through cancel_task, the others say they can't", () => {
    vi.useFakeTimers();
    const uninstall = installTaskEvents();
    const base = { type: "task" as const, message: null, fraction: null, done: false };
    act(() => {
      emitLocalIdeEvent({ ...base, id: 41, title: "Building workspace", cancellable: true });
      emitLocalIdeEvent({ ...base, id: 42, title: "Loading", cancellable: false });
      vi.advanceTimersByTime(600);
    });
    cancelTask(41);
    expect(cancelTaskCommand).toHaveBeenCalledWith(41);
    expect(useTasks.getState().tasks.find((t) => t.id === 42)).toMatchObject({
      cancel: undefined,
      uncancellable: "This task can't be cancelled",
    });
    uninstall();
  });

  it("loads active host tasks on mount so newly opened windows show running background clones", async () => {
    isTauriMock.mockReturnValue(true);
    activeTasksCommand.mockResolvedValueOnce([
      { id: 99, title: "Checking out", message: "weather: A trunk", fraction: null, cancellable: true },
    ]);
    const uninstall = installTaskEvents();
    await vi.waitFor(() =>
      expect(useTasks.getState().tasks.find((t) => t.id === 99)).toMatchObject({
        title: "Checking out",
        message: "weather: A trunk",
      }),
    );
    cancelTask(99);
    expect(cancelTaskCommand).toHaveBeenCalledWith(99);
    uninstall();
  });
});

it("shows progress and uncancellable tasks through an action without the status bar", async () => {
  const { registerShellActions } = await import("./shellActions");
  const { executeAction } = await import("@/platform/actions");
  const dispose = registerShellActions();
  try {
    upsertTask({ id: "scan", title: "Scanning", message: "Reading files", fraction: 0.25, done: false });
    render(<BackgroundTasksHost />);
    await act(() => executeAction("view.backgroundTasks"));
    expect(screen.getByRole("dialog", { name: "Background tasks" })).toHaveTextContent("25%");
    expect(screen.getByText("Reading files")).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
  } finally {
    dispose();
  }
});

it("pauses and resumes the same project scan from its progress row", async () => {
  const { registerShellActions } = await import("./shellActions");
  const { executeAction } = await import("@/platform/actions");
  const dispose = registerShellActions();
  const uninstall = installTaskEvents();
  try {
    setIndexing(true, 10, 20, { id: 77, paused: false });
    const progress = {
      type: "task" as const,
      id: 77,
      title: "Indexing",
      message: "10 / 50 files",
      fraction: 0.2,
      done: false,
      cancellable: false,
    };
    emitLocalIdeEvent(progress);
    render(<BackgroundTasksHost />);
    await act(() => executeAction("view.backgroundTasks"));
    fireEvent.click(screen.getByRole("button", { name: "Pause Indexing" }));
    expect(indexSetPaused).toHaveBeenCalledWith(77, true);
    act(() => {
      emitLocalIdeEvent({
        type: "indexState",
        indexing: true,
        files: 10,
        symbols: 20,
        scan: { id: 77, paused: true },
      });
      emitLocalIdeEvent(progress);
    });
    expect(screen.getByText("Indexing Paused")).toBeVisible();
    expect(screen.getByText("20%")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Resume Indexing" }));
    expect(indexSetPaused).toHaveBeenCalledWith(77, false);
    fireEvent.keyDown(document, { key: "Escape" });
  } finally {
    uninstall();
    dispose();
  }
});

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setContext } from "@/platform/context";
import { beginTermination, endTermination, TerminationOverlay } from "@/features/app/termination";
import { BackgroundTasksHost, showBackgroundTasks, StatusBar, TaskStatus } from "@/workbench/StatusBar";
import { useProject } from "@/platform/project";
import { provideProgressRenderer, registerStatusItem, TASK_LIST_SKIN_LIMIT } from "@/workbench/contributions";
import { removeTask, upsertTask, useTasks } from "@/workbench/tasks";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { FRAME_TAG } from "../views/frame";
import { ProgressSkin, projectProgressBar } from "../views/progressBar";

const disposers: (() => void)[] = [];
beforeEach(() => disposers.push(provideProgressRenderer(ProgressSkin)));
afterEach(() => {
  cleanup();
  disposers.splice(0).forEach((dispose) => dispose());
  useTasks.setState({ tasks: [] });
  setPluginsBackend(null);
  vi.restoreAllMocks();
});

const decl = { id: "runner", web: "web/index.html", width: 120, height: 20 };
const task = { id: "index", title: "Indexing", message: null, fraction: null, done: false };

function post(frame: HTMLIFrameElement, op: string, call: number, args?: object) {
  window.dispatchEvent(
    new MessageEvent("message", { source: frame.contentWindow, data: { tag: FRAME_TAG, op, call, args } }),
  );
}

function loadDocument(frame: HTMLIFrameElement): { version: number; port: MessagePort } {
  const receive = vi.spyOn(frame.contentWindow!, "postMessage");
  fireEvent.load(frame);
  const call = receive.mock.calls.findLast(([message]) => "progressDocument" in message);
  receive.mockRestore();
  const version = call?.[0].progressDocument;
  const port: MessagePort = call?.at(2)?.[0];
  expect(version).toEqual(expect.any(Number));
  expect(port).toBeInstanceOf(MessagePort);
  disposers.push(() => port.close());
  return { version, port };
}

function setFrameReady(frame: HTMLIFrameElement, documentVersion: number, ready = true) {
  act(() => post(frame, "progress.ready", 1, { documentVersion, ready }));
}

it("restores native progress when readiness is withdrawn or the active document leaves", async () => {
  const webPageUrl = vi.fn(async () => "about:blank");
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
  disposers.push(projectProgressBar("skin.status", decl));
  upsertTask({ ...task, fraction: 0.42 });
  const { container } = render(<TaskStatus />);
  const frame = await waitFor(() => {
    const node = container.querySelector("iframe");
    expect(node).not.toBeNull();
    return node!;
  });
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.hasAttribute("inert")).toBe(true);
  const bar = () => screen.getByRole("progressbar", { name: task.title });
  const first = loadDocument(frame);
  setFrameReady(frame, first.version);
  expect(bar().contains(frame)).toBe(true);
  setFrameReady(frame, first.version, false);
  expect(bar().contains(frame)).toBe(false);
  expect(bar().getAttribute("aria-valuenow")).toBe("42");
  setFrameReady(frame, first.version);
  expect(bar().contains(frame)).toBe(true);
  first.port.postMessage(null);
  await waitFor(() => expect(bar().contains(frame)).toBe(false));
  setFrameReady(frame, first.version);
  expect(bar().contains(frame)).toBe(false);

  const second = loadDocument(frame);
  setFrameReady(frame, first.version);
  expect(bar().contains(frame)).toBe(false);
  setFrameReady(frame, second.version);
  expect(bar().contains(frame)).toBe(true);
});

it("does not load a skin in Restricted Mode or behind the project opening page", async () => {
  const webPageUrl = vi.fn(async () => "about:blank");
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
  disposers.push(projectProgressBar("skin.first", decl));
  const previous = useProject.getState();
  disposers.push(() => useProject.setState(previous, true));
  useProject.setState({ openingPath: "/new-project" });
  upsertTask(task);
  const { container } = render(<TaskStatus />);
  expect(screen.getByRole("progressbar", { name: task.title })).toBeTruthy();
  expect(webPageUrl).not.toHaveBeenCalled();

  act(() =>
    useProject.setState({ openingPath: null, project: { trusted: false } as NonNullable<typeof previous.project> }),
  );
  expect(screen.getByRole("progressbar", { name: task.title })).toBeTruthy();
  expect(container.querySelector("iframe")).toBeNull();
  expect(webPageUrl).not.toHaveBeenCalled();

  act(() => useProject.setState({ project: previous.project }));
  await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
  act(() => useProject.setState({ openingPath: "/new-project" }));
  expect(container.querySelector("iframe")).toBeNull();
});

it("keeps native progress until the frame is ready, then follows the task and preserves the popup", async () => {
  const webPageUrl = vi.fn(async () => "about:blank");
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
  disposers.push(projectProgressBar("skin.first", decl));
  const { container } = render(
    <>
      <TaskStatus />
      <BackgroundTasksHost />
    </>,
  );
  expect(webPageUrl).not.toHaveBeenCalled();
  expect(screen.queryByRole("progressbar")).toBeNull();

  act(() => upsertTask(task));
  const bar = () => screen.getByRole("progressbar", { name: task.title });
  expect(bar().hasAttribute("aria-valuenow")).toBe(false);
  const frame = await waitFor(() => {
    const node = container.querySelector("iframe");
    expect(node).not.toBeNull();
    return node!;
  });
  const loaded = loadDocument(frame);
  expect(frame.getAttribute("src")).toContain("openidea=progress");
  expect(bar().contains(frame)).toBe(false);
  const receive = vi.spyOn(frame.contentWindow!, "postMessage");
  act(() => post(frame, "progress.get", 1));
  await waitFor(() =>
    expect(receive).toHaveBeenCalledWith(
      {
        tag: FRAME_TAG,
        reply: 1,
        value: { title: task.title, message: null, fraction: null, done: false },
      },
      "*",
      [],
    ),
  );
  setFrameReady(frame, loaded.version);
  expect(bar().contains(frame)).toBe(true);

  act(() => {
    upsertTask({ ...task, fraction: 0.25 });
    upsertTask({ ...task, fraction: 2 });
  });
  expect(bar().getAttribute("aria-valuenow")).toBe("100");
  await waitFor(() =>
    expect(receive.mock.calls.filter(([m]) => "progress" in m)).toEqual([
      [{ tag: FRAME_TAG, progress: { title: task.title, message: null, fraction: 1, done: false } }, "*", []],
    ]),
  );
  fireEvent.click(screen.getByRole("button", { name: "Background tasks: Indexing" }));
  expect(screen.getByRole("heading", { name: "Background Tasks" })).toBeTruthy();
  act(() => removeTask(task.id));
  expect(container.querySelector("iframe")).toBeNull();
  expect(screen.queryByRole("progressbar")).toBeNull();
});

it("keeps native progress on load failure and tries the next skin after removal", async () => {
  const webPageUrl = vi.fn(async (pluginId: string) => {
    if (pluginId === "skin.first") throw new Error("missing page");
    return "about:blank";
  });
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
  const off = projectProgressBar("skin.first", decl);
  disposers.push(off, projectProgressBar("skin.second", decl));
  upsertTask({ ...task, fraction: 0.42 });
  const { container } = render(<TaskStatus />);
  await waitFor(() => expect(webPageUrl).toHaveBeenCalledTimes(1));
  expect(container.querySelector("iframe")).toBeNull();
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("42");
  act(off);
  await waitFor(() => expect(container.querySelector("iframe")?.dataset.pluginWebview).toBe("skin.second"));
});

it("delivers the settled task after get sees an intermediate update", async () => {
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl: async () => "about:blank" });
  disposers.push(projectProgressBar("skin.first", decl));
  upsertTask(task);
  const { container } = render(<TaskStatus />);
  const frame = await waitFor(() => {
    const node = container.querySelector("iframe");
    expect(node).not.toBeNull();
    return node!;
  });
  const receive = vi.spyOn(frame.contentWindow!, "postMessage");
  act(() => {
    upsertTask({ ...task, fraction: 0.25 });
    post(frame, "progress.get", 1);
    upsertTask(task);
  });
  await waitFor(() => {
    expect(receive).toHaveBeenCalledWith(
      { tag: FRAME_TAG, reply: 1, value: { title: task.title, message: null, fraction: 0.25, done: false } },
      "*",
      [],
    );
    expect(receive).toHaveBeenCalledWith(
      { tag: FRAME_TAG, progress: { title: task.title, message: null, fraction: null, done: false } },
      "*",
      [],
    );
  });
});

it("retains registration order when a skin becomes eligible again", async () => {
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl: async () => "about:blank" });
  const when = "plugin.skin.first.showing";
  setContext(when, false);
  disposers.push(projectProgressBar("skin.first", { ...decl, when }), projectProgressBar("skin.second", decl), () =>
    setContext(when, false),
  );
  upsertTask(task);
  const { container } = render(<TaskStatus />);
  const selected = () => container.querySelector("iframe")?.dataset.pluginWebview;
  await waitFor(() => expect(selected()).toBe("skin.second"));
  act(() => setContext(when, true));
  await waitFor(() => expect(selected()).toBe("skin.first"));
  act(() => setContext(when, false));
  await waitFor(() => expect(selected()).toBe("skin.second"));
  act(() => setContext(when, true));
  await waitFor(() => expect(selected()).toBe("skin.first"));
});

it("waits for the new frame when the status widget moves into and out of overflow", async () => {
  let resize: (() => void) | undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: () => void) {
        resize ??= cb;
      }
      observe() {}
      disconnect() {}
    },
  );
  disposers.push(() => vi.unstubAllGlobals());
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(100);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const width = this.dataset.statusItem ? 150 : 0;
    return { width, height: 20, top: 0, bottom: 20, left: 0, right: width } as DOMRect;
  });
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl: async () => "about:blank" });
  disposers.push(
    projectProgressBar("skin.first", decl),
    registerStatusItem({ id: "workbench.tasks", align: "right", priority: 0, component: TaskStatus }),
  );
  upsertTask(task);
  render(<StatusBar />);
  act(() => resize?.());
  const getFrame = () => document.querySelector<HTMLIFrameElement>("iframe");
  const waitForFrame = () =>
    waitFor(() => {
      const frame = getFrame();
      expect(frame).not.toBeNull();
      return frame!;
    });
  const hidden = await waitForFrame();
  setFrameReady(hidden, loadDocument(hidden).version);
  expect(hidden.parentElement?.dataset.ready).toBe("true");

  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  const popup = screen.getByRole("dialog", { name: "Show more" });
  const moved = await waitForFrame();
  expect(moved).not.toBe(hidden);
  expect(popup.contains(moved)).toBe(true);
  const loaded = loadDocument(moved);
  expect(moved.parentElement?.dataset.ready).toBe("false");
  expect(popup.querySelector("[role=progressbar]")?.contains(moved)).toBe(false);
  setFrameReady(moved, loaded.version);
  expect(moved.parentElement?.dataset.ready).toBe("true");

  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  const returned = await waitForFrame();
  expect(returned).not.toBe(moved);
  expect(returned.parentElement?.dataset.ready).toBe("false");
});

it("does not run skin frames and falls back to native progress when reduce-motion is on", async () => {
  const root = document.documentElement;
  disposers.push(() => root.removeAttribute("data-reduce-motion"));
  root.toggleAttribute("data-reduce-motion", true);
  const webPageUrl = vi.fn(async () => "about:blank");
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
  disposers.push(projectProgressBar("skin.first", decl));
  upsertTask({ ...task, fraction: 0.5 });
  const { container } = render(<TaskStatus />);
  const bar = () => screen.getByRole("progressbar", { name: task.title });
  expect(bar().getAttribute("aria-valuenow")).toBe("50");
  expect(container.querySelector("iframe")).toBeNull();
  expect(webPageUrl).not.toHaveBeenCalled();

  act(() => {
    root.removeAttribute("data-reduce-motion");
  });
  const frame = await waitFor(() => {
    const node = container.querySelector("iframe");
    expect(node).not.toBeNull();
    return node!;
  });
  setFrameReady(frame, loadDocument(frame).version);
  expect(bar().contains(frame)).toBe(true);

  act(() => {
    root.toggleAttribute("data-reduce-motion", true);
  });
  await waitFor(() => {
    expect(container.querySelector("iframe")).toBeNull();
    expect(bar().getAttribute("aria-valuenow")).toBe("50");
  });
});

it("skins task-list rows independently up to the concurrent frame limit", async () => {
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl: async () => "about:blank" });
  disposers.push(
    projectProgressBar("skin.status", decl),
    projectProgressBar("skin.list", { ...decl, surfaces: ["task-list"] }),
  );
  const total = TASK_LIST_SKIN_LIMIT + 2;
  for (let i = 1; i <= total; i++) {
    upsertTask({
      id: `task-${i}`,
      title: `Task ${i}`,
      message: `Step ${i}`,
      fraction: i / 10,
      done: false,
      cancel: () => removeTask(`task-${i}`),
    });
  }
  render(
    <>
      <TaskStatus />
      <BackgroundTasksHost />
    </>,
  );
  const statusFrame = await waitFor(() => {
    const node = document.querySelector<HTMLIFrameElement>('iframe[data-plugin-webview="skin.status"]');
    expect(node).not.toBeNull();
    return node!;
  });
  expect(statusFrame.parentElement?.dataset.surface).toBe("status-bar");
  expect(document.querySelectorAll('iframe[data-plugin-webview="skin.list"]').length).toBe(0);

  act(() => showBackgroundTasks());
  const popup = screen.getByRole("dialog", { name: "Background tasks" });
  const listFrames = await waitFor(() => {
    const nodes = popup.querySelectorAll<HTMLIFrameElement>('iframe[data-plugin-webview="skin.list"]');
    expect(nodes.length).toBe(TASK_LIST_SKIN_LIMIT);
    return [...nodes];
  });
  for (const frame of listFrames) {
    expect(frame.parentElement?.dataset.surface).toBe("task-list");
    setFrameReady(frame, loadDocument(frame).version);
  }
  for (let i = 1; i <= total; i++) {
    const bar = popup.querySelector(`[role="progressbar"][aria-label="Task ${i}"]`)!;
    expect(bar.getAttribute("aria-valuenow")).toBe(String(i * 10));
    expect(bar.querySelector("iframe") !== null).toBe(i <= TASK_LIST_SKIN_LIMIT);
  }

  fireEvent.click(screen.getByRole("button", { name: "Cancel Task 1" }));
  await waitFor(() => {
    const nodes = popup.querySelectorAll<HTMLIFrameElement>('iframe[data-plugin-webview="skin.list"]');
    expect(nodes.length).toBe(TASK_LIST_SKIN_LIMIT);
  });
  const promoted = popup.querySelectorAll<HTMLIFrameElement>('iframe[data-plugin-webview="skin.list"]')[
    TASK_LIST_SKIN_LIMIT - 1
  ]!;
  setFrameReady(promoted, loadDocument(promoted).version);
  const promotedBar = popup.querySelector(`[role="progressbar"][aria-label="Task ${TASK_LIST_SKIN_LIMIT + 1}"]`)!;
  expect(promotedBar.contains(promoted)).toBe(true);
});

it("skins modal-dialog progress bars only when a skin opts into modal-dialog", async () => {
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl: async () => "about:blank" });
  const offStatus = projectProgressBar("skin.status", decl);
  disposers.push(offStatus, () => endTermination());
  act(() => beginTermination(["dev-server"], () => {}));
  render(<TerminationOverlay />);
  expect(screen.getByRole("progressbar", { name: "Terminating" })).toBeTruthy();
  expect(document.querySelector('iframe[data-plugin-webview="skin.status"]')).toBeNull();

  const offDialog = projectProgressBar("skin.modal", { ...decl, surfaces: ["modal-dialog"] });
  disposers.push(offDialog);
  const frame = await waitFor(() => {
    const node = document.querySelector<HTMLIFrameElement>('iframe[data-plugin-webview="skin.modal"]');
    expect(node).not.toBeNull();
    return node!;
  });
  expect(frame.parentElement?.dataset.surface).toBe("modal-dialog");
  setFrameReady(frame, loadDocument(frame).version);
  expect(screen.getByRole("progressbar", { name: "Terminating 'dev-server'" }).contains(frame)).toBe(true);
});

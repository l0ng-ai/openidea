import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setContext } from "@/platform/context";
import { BackgroundTasksHost, StatusBar, TaskStatus } from "@/workbench/StatusBar";
import { useProject } from "@/platform/project";
import { ProgressSlot, provideProgressRenderer, registerStatusItem } from "@/workbench/contributions";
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

it("uses independent snapshots and readiness for each surface", async () => {
  const webPageUrl = vi.fn(async () => "about:blank");
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
  disposers.push(
    projectProgressBar("skin.status", decl),
    projectProgressBar("skin.startup", { ...decl, surfaces: ["project-opening", "settings-loading"] }),
  );
  upsertTask(task);
  const opening = { title: "Opening project", message: "Downloading", fraction: 0.42, done: false };
  const loading = { title: "Loading settings", message: null, fraction: null, done: false };
  const slots = (snapshot = opening) => (
    <>
      <TaskStatus />
      <ProgressSlot surface="project-opening" snapshot={snapshot} fallback={<span>Native project</span>} />
      <ProgressSlot surface="settings-loading" snapshot={loading} fallback={<span>Native settings</span>} />
    </>
  );
  const { container, rerender } = render(slots());
  const [status, project, settings] = await waitFor(() => {
    const frames = [...container.querySelectorAll("iframe")];
    expect(frames).toHaveLength(3);
    return frames;
  });
  expect(status!.dataset.pluginWebview).toBe("skin.status");
  expect(project!.dataset.pluginWebview).toBe("skin.startup");
  expect(settings!.dataset.pluginWebview).toBe("skin.startup");
  expect(settings!.getAttribute("sandbox")).toBe("allow-scripts");
  expect(settings!.hasAttribute("inert")).toBe(true);

  const projectMessages = vi.spyOn(project!.contentWindow!, "postMessage");
  const settingsMessages = vi.spyOn(settings!.contentWindow!, "postMessage");
  act(() => {
    post(project!, "progress.get", 1);
    post(settings!, "progress.get", 2);
    post(project!, "progress.ready", 3);
  });
  expect(projectMessages).toHaveBeenCalledWith({ tag: FRAME_TAG, reply: 1, value: opening }, "*", []);
  expect(settingsMessages).toHaveBeenCalledWith({ tag: FRAME_TAG, reply: 2, value: loading }, "*", []);
  expect(screen.getByText("Native project")).toBeTruthy();
  fireEvent.load(project!);
  fireEvent.load(settings!);
  expect(screen.getByRole("progressbar", { name: opening.title }).getAttribute("aria-valuenow")).toBe("42");
  expect(screen.getByText("Native settings")).toBeTruthy();
  expect(settingsMessages.mock.calls.some(([m]) => m.reply === 1 || m.reply === 3)).toBe(false);

  const next = { ...opening, fraction: 0.64 };
  rerender(slots(next));
  await waitFor(() => expect(projectMessages).toHaveBeenCalledWith({ tag: FRAME_TAG, progress: next }, "*", []));
  expect(settingsMessages.mock.calls.some(([m]) => m.progress?.title === opening.title)).toBe(false);
  act(() => post(project!, "progress.ready", 4, { ready: false }));
  expect(screen.getByText("Native project")).toBeTruthy();
  act(() => post(project!, "progress.ready", 5));
  expect(screen.queryByText("Native project")).toBeNull();
  fireEvent.load(project!);
  expect(screen.getByText("Native project")).toBeTruthy();
});

it("does not load a skin in Restricted Mode or behind the project opening page", async () => {
  const webPageUrl = vi.fn(async () => "about:blank");
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
  disposers.push(projectProgressBar("skin.first", { ...decl, surfaces: ["status-bar", "project-opening"] }));
  const previous = useProject.getState();
  disposers.push(() => useProject.setState(previous, true));
  useProject.setState({ openingPath: "/new-project" });
  upsertTask(task);
  const { container, rerender } = render(<TaskStatus />);
  expect(screen.getByRole("progressbar", { name: task.title })).toBeTruthy();
  expect(webPageUrl).not.toHaveBeenCalled();

  act(() =>
    useProject.setState({ openingPath: null, project: { trusted: false } as NonNullable<typeof previous.project> }),
  );
  rerender(<ProgressSlot surface="project-opening" snapshot={task} fallback={<span>Restricted fallback</span>} />);
  expect(screen.getByText("Restricted fallback")).toBeTruthy();
  expect(container.querySelector("iframe")).toBeNull();
  expect(webPageUrl).not.toHaveBeenCalled();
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
  fireEvent.load(frame);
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
  act(() => post(frame, "progress.ready", 2));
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
  fireEvent.load(hidden);
  act(() => post(hidden, "progress.ready", 1));
  expect(hidden.parentElement?.dataset.ready).toBe("true");

  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  const popup = screen.getByRole("dialog", { name: "Show more" });
  const moved = await waitForFrame();
  expect(moved).not.toBe(hidden);
  expect(popup.contains(moved)).toBe(true);
  fireEvent.load(moved);
  expect(moved.parentElement?.dataset.ready).toBe("false");
  expect(popup.querySelector("[role=progressbar]")?.contains(moved)).toBe(false);
  act(() => post(moved, "progress.ready", 1));
  expect(moved.parentElement?.dataset.ready).toBe("true");

  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  const returned = await waitForFrame();
  expect(returned).not.toBe(moved);
  expect(returned.parentElement?.dataset.ready).toBe("false");
});

it("sends live changes to the IDE reduce-motion preference", async () => {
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
  const root = document.documentElement;
  disposers.push(() => root.removeAttribute("data-reduce-motion"));
  for (const reduce of [true, false]) {
    root.toggleAttribute("data-reduce-motion", reduce);
    await waitFor(() =>
      expect(receive).toHaveBeenLastCalledWith(
        expect.objectContaining({
          theme: expect.objectContaining({
            vars: expect.objectContaining({ "--openidea-reduce-motion": reduce ? "1" : "0" }),
          }),
        }),
        "*",
        [],
      ),
    );
  }
});

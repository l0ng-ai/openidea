import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEntry, AgentTask } from "@/bindings";

const ipc = vi.hoisted(() => ({ entries: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: {
    agentEntries: ipc.entries,
    agentChanges: async () => ({ status: "ok", data: [] }),
    agentGroupedChanges: async () => ({
      status: "ok",
      data: { uncommitted: [], commits: [] },
    }),
    vcsBranchInfo: async () => ({ status: "ok", data: { head: "main" } }),
  },
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: () => Promise.resolve(() => {}),
  }),
}));

import styles from "../Session.module.css";
import { SessionEditor } from "../SessionEditor";
import { useAgents } from "../store";

const entries: AgentEntry[] = [
  { type: "agent", text: "one" },
  { type: "agent", text: "two" },
];

const task: AgentTask = {
  id: "follow",
  title: "Test task",
  provider: "codex",
  status: "running",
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
  capabilities: { fork: true, rollback: true, steer: true, images: true },
};

/** Row resize callbacks, so a test can report a row laid out after its render. */
const observers: { callback: ResizeObserverCallback; targets: Set<Element> }[] = [];
const OriginalResizeObserver = globalThis.ResizeObserver;

beforeEach(() => {
  observers.length = 0;
  globalThis.ResizeObserver = class {
    private entry: { callback: ResizeObserverCallback; targets: Set<Element> };
    constructor(callback: ResizeObserverCallback) {
      this.entry = { callback, targets: new Set() };
      observers.push(this.entry);
    }
    observe(target: Element) {
      this.entry.targets.add(target);
    }
    unobserve(target: Element) {
      this.entry.targets.delete(target);
    }
    disconnect() {
      this.entry.targets.clear();
    }
  } as unknown as typeof ResizeObserver;
  ipc.entries.mockReset().mockResolvedValue({ status: "ok", data: entries });
  useAgents.setState({
    loaded: true,
    tasks: new Map([[task.id, task]]),
    entries: new Map(),
    composers: new Map(),
    scrollPositions: new Map(),
    focus: null,
  });
});

afterEach(() => {
  globalThis.ResizeObserver = OriginalResizeObserver;
});

async function mount() {
  const { container } = render(
    <SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />,
  );
  const row = await waitFor(() => {
    const found = container.querySelectorAll(`.${styles.conversationRow}`);
    expect(found.length).toBeGreaterThan(1);
    return found[found.length - 1]!;
  });
  const scroller = row.parentElement as HTMLElement;
  const size = { content: 1000, top: 0 };
  Object.defineProperty(scroller, "clientHeight", {
    value: 400,
    configurable: true,
  });
  Object.defineProperty(scroller, "scrollHeight", {
    get: () => size.content,
    configurable: true,
  });
  Object.defineProperty(scroller, "scrollTop", {
    get: () => size.top,
    set: (next: number) => {
      size.top = Math.max(0, Math.min(next, size.content - 400));
    },
    configurable: true,
  });
  scroller.scrollTop = 600;
  act(() => {
    scroller.dispatchEvent(new Event("scroll"));
  });
  const grow = (content: number) => {
    size.content = content;
    const rowObserver = observers.find((o) => o.targets.has(row));
    expect(rowObserver).toBeTruthy();
    act(() => rowObserver!.callback([], {} as ResizeObserver));
  };
  return { scroller, grow };
}

it("keeps following the end when a row grows without a render", async () => {
  const { scroller, grow } = await mount();
  // The last row lays out taller after the render that added it.
  grow(1080);
  expect(scroller.scrollTop).toBe(680);
});

it("leaves the offset alone when a row grows after the reader scrolled up", async () => {
  const { scroller, grow } = await mount();
  act(() => {
    scroller.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: -100,
        bubbles: true,
        cancelable: true,
      }),
    );
    scroller.scrollTop = 500;
    scroller.dispatchEvent(new Event("scroll"));
  });
  grow(1080);
  expect(scroller.scrollTop).toBe(500);
});

it("leaves an offset something else moved to onScroll", async () => {
  const { scroller, grow } = await mount();
  // Moved without its scroll event yet (Find centring a match): not pulled back by a resize.
  scroller.scrollTop = 300;
  grow(1080);
  expect(scroller.scrollTop).toBe(300);
});

it.each(["scrollbar", "wheel"])("keeps the reader's place after a small downward %s adjustment", async (input) => {
  const { scroller, grow } = await mount();
  if (input === "scrollbar") fireEvent.pointerDown(scroller);
  else fireEvent.wheel(scroller, { deltaY: -30 });
  scroller.scrollTop = 570;
  fireEvent.scroll(scroller);
  if (input === "wheel") fireEvent.wheel(scroller, { deltaY: 10 });
  scroller.scrollTop = 580;
  fireEvent.scroll(scroller);
  if (input === "scrollbar") fireEvent.pointerUp(window);

  grow(1080);
  expect(scroller.scrollTop).toBe(580);

  scroller.scrollTop = 680;
  fireEvent.scroll(scroller);
  grow(1100);
  expect(scroller.scrollTop).toBe(700);
});

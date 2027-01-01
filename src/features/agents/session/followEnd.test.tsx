import { conversationOf } from "@/test/conversation";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEntry, AgentTask } from "@/bindings";

const ipc = vi.hoisted(() => ({ entries: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: {
    get agentConversation() {
      return conversationOf(this.agentEntries);
    },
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
  return { scroller, grow, row, size };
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

it.each([
  {
    delta: 100,
    mode: WheelEvent.DOM_DELTA_PIXEL,
    nativeTop: 574,
    scenario: "WebKit clamps the step to the previous frame",
  },
  {
    delta: 3,
    mode: WheelEvent.DOM_DELTA_LINE,
    nativeTop: 600,
    scenario: "a line wheel reaches the end before another chunk",
  },
])("resumes following when $scenario", async ({ delta, mode, nativeTop }) => {
  const { scroller, grow } = await mount();
  fireEvent.wheel(scroller, { deltaY: -100 });
  scroller.scrollTop = 500;
  fireEvent.scroll(scroller);

  fireEvent.wheel(scroller, { deltaY: delta, deltaMode: mode });
  scroller.scrollTop = nativeTop;
  grow(1080);
  fireEvent.scroll(scroller);
  expect(scroller.scrollTop).toBe(680);
  grow(1120);
  expect(scroller.scrollTop).toBe(720);
});

it("lets an upward gesture cancel a pending return to the end", async () => {
  const { scroller, grow } = await mount();
  fireEvent.wheel(scroller, { deltaY: -100 });
  scroller.scrollTop = 500;
  fireEvent.scroll(scroller);
  fireEvent.wheel(scroller, { deltaY: 120 });
  fireEvent.wheel(scroller, { deltaY: -20 });
  scroller.scrollTop = 580;
  fireEvent.scroll(scroller);
  grow(1080);
  expect(scroller.scrollTop).toBe(580);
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

it("keeps following the end when clicking message text before a layout height change", async () => {
  const { scroller, grow, row, size } = await mount();
  const textNode = row.querySelector("p") ?? row;

  // Clicking text inside a message must not count as a user scroll gesture.
  fireEvent.pointerDown(textNode);
  fireEvent.pointerUp(window);

  // A layout-driven height increase followed by a browser scroll event at the old offset
  // stays in follow-end mode and advances to the new end.
  size.content = 1200;
  fireEvent.scroll(scroller);
  expect(scroller.scrollTop).toBe(800);

  grow(1300);
  expect(scroller.scrollTop).toBe(900);
});

it("keeps text anchored when an earlier history batch prepends while pointer is down on message text", async () => {
  const longHistory: AgentEntry[] = Array.from({ length: 100 }, (_, i) => ({
    type: "agent",
    text: `Entry ${i}`,
  }));
  ipc.entries.mockResolvedValue({ status: "ok", data: longHistory });
  // Prevent the initial render from immediately chaining all batches before we attach geometry:
  // start scrolled away, then jump to the bottom so `start > 0` batches load under our mock layout.
  useAgents.setState({
    loaded: true,
    tasks: new Map([[task.id, task]]),
    entries: new Map([[task.id, longHistory]]),
    composers: new Map(),
    scrollPositions: new Map(),
    focus: null,
  });

  const { container } = render(
    <SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />,
  );
  const scroller = await waitFor(() => {
    const found = container.querySelector<HTMLElement>(`.${styles.conversationRow}`)?.parentElement;
    expect(found).toBeTruthy();
    return found!;
  });

  const rowHeight = 100;
  const viewport = 400;
  const rowsOf = () => [...scroller.querySelectorAll(`:scope > .${styles.conversationRow}`)];
  let top = 0;
  const totalHeight = () => rowsOf().length * rowHeight;
  Object.defineProperty(scroller, "clientHeight", { value: viewport, configurable: true });
  Object.defineProperty(scroller, "scrollHeight", { get: totalHeight, configurable: true });
  Object.defineProperty(scroller, "scrollTop", {
    get: () => Math.max(0, Math.min(top, Math.max(0, totalHeight() - viewport))),
    set: (next: number) => {
      top = Math.max(0, Math.min(next, Math.max(0, totalHeight() - viewport)));
    },
    configurable: true,
  });
  const originalRect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    if (this === scroller) return new DOMRect(0, 0, 600, viewport);
    if (this.parentElement === scroller && this.classList.contains(styles.conversationRow!)) {
      const idx = rowsOf().indexOf(this);
      if (idx >= 0) return new DOMRect(0, idx * rowHeight - scroller.scrollTop, 600, rowHeight);
    }
    return originalRect.call(this);
  };

  try {
    scroller.scrollTop = totalHeight() - viewport;
    fireEvent.scroll(scroller);

    const lastRow = rowsOf().at(-1)!;
    const textTarget = lastRow.querySelector("p") ?? lastRow;
    const beforeBottom = lastRow.getBoundingClientRect().top;

    // Hold pointer down on message text while background history batches prepend.
    fireEvent.pointerDown(textTarget);
    await waitFor(() => expect(rowsOf().length).toBeGreaterThanOrEqual(80));
    expect(lastRow.getBoundingClientRect().top).toBe(beforeBottom);
    fireEvent.pointerUp(window);

    // Wait for all batches to finish; the stream must remain at the bottom.
    await waitFor(() => expect(rowsOf().length).toBe(100));
    expect(scroller.scrollTop).toBe(totalHeight() - viewport);
  } finally {
    Element.prototype.getBoundingClientRect = originalRect;
  }
});

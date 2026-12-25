import { conversationOf } from "@/test/conversation";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEntry, AgentTask } from "@/bindings";

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: {
    get agentConversation() {
      return conversationOf(this.agentEntries);
    },
    agentEntries: async () => ({
      status: "ok",
      data: useAgents.getState().entries.get(task.id) ?? [],
    }),
    agentChanges: async () => ({ status: "ok", data: [] }),
    agentGroupedChanges: async () => ({
      status: "ok",
      data: { uncommitted: [], commits: [] },
    }),
    agentRespond: async (_taskId: string, id: number, chosen: string | null) => {
      const current = useAgents.getState().entries.get(task.id) ?? [];
      useAgents.setState({
        entries: new Map([
          [
            task.id,
            current.map((entry) =>
              entry.type === "permission" && entry.id === id ? { ...entry, chosen: chosen ?? "Cancelled" } : entry,
            ),
          ],
        ]),
      });
      return { status: "ok", data: null };
    },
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

const task: AgentTask = {
  id: "anchor",
  title: "Test task",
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
  capabilities: { fork: true, rollback: true, steer: true, images: true },
};

const agent = (text: string): AgentEntry => ({ type: "agent", text });

let scroller: HTMLElement | null = null;
/** Rows stack from the top of the stream: a row with a form or "tall" is 500px/300px, "compact" is 30px, any other 100px. */
const height = (row: Element) => {
  if (row.querySelector("form")) return 500;
  if (row.textContent?.includes("huge")) return 600;
  if (row.textContent?.includes("tall")) return 300;
  if (row.textContent?.includes("compact") || row.classList.contains(styles.working!)) return 30;
  return 100;
};
const rowsOf = (el: HTMLElement) => [...el.querySelectorAll(`:scope > .${styles.conversationRow}`)];
const childrenOf = (el: HTMLElement) =>
  [...el.children].filter(
    (child) => child.classList.contains(styles.conversationRow!) || child.classList.contains(styles.working!),
  );
const slackOf = (el: HTMLElement) => parseFloat(el.style.getPropertyValue("--stream-slack")) || 0;
const original = Element.prototype.getBoundingClientRect;

function attachScrollGeometry(el: HTMLElement, viewport = 400) {
  scroller = el;
  let top = el.scrollTop;
  const totalHeight = () => childrenOf(el).reduce((sum, child) => sum + height(child), 0) + slackOf(el);
  Object.defineProperty(el, "clientHeight", { value: viewport, configurable: true });
  Object.defineProperty(el, "scrollHeight", {
    get: totalHeight,
    configurable: true,
  });
  Object.defineProperty(el, "scrollTop", {
    get: () => Math.max(0, Math.min(top, Math.max(0, totalHeight() - viewport))),
    set: (next: number) => {
      top = Math.max(0, Math.min(next, Math.max(0, totalHeight() - viewport)));
    },
    configurable: true,
  });
}

beforeEach(() => {
  useAgents.setState({
    loaded: true,
    tasks: new Map([[task.id, task]]),
    entries: new Map([
      [task.id, [agent("tall one"), agent("two"), agent("three"), agent("four"), agent("five"), agent("six")]],
    ]),
    composers: new Map(),
    scrollPositions: new Map(),
    focus: null,
  });
  Element.prototype.getBoundingClientRect = function (this: Element) {
    if (scroller && this === scroller) return new DOMRect(0, 0, 600, 400);
    if (scroller && this.parentElement === scroller) {
      let top = -scroller.scrollTop;
      for (const child of childrenOf(scroller)) {
        if (child === this) return new DOMRect(0, top, 600, height(child));
        top += height(child);
      }
    }
    return original.call(this);
  };
});

afterEach(() => {
  Element.prototype.getBoundingClientRect = original;
  scroller = null;
});

it("keeps the row at the top of the view in place when a row above it gets shorter", async () => {
  const { container } = render(
    <SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />,
  );
  const el = await waitFor(() => {
    const found = container.querySelector<HTMLElement>(`.${styles.conversationRow}`)?.parentElement;
    expect(found).toBeTruthy();
    return found!;
  });
  attachScrollGeometry(el);
  // Scrolled up from the end: "two" is at the top of the view, 50px of it above.
  fireEvent.wheel(el, { deltaY: -4 });
  el.scrollTop = 350;
  fireEvent.scroll(el);

  // The first row gets 200px shorter above the view.
  act(() => {
    useAgents.setState({
      entries: new Map([
        [task.id, [agent("one"), agent("two"), agent("three"), agent("four"), agent("five"), agent("six")]],
      ]),
    });
  });
  expect(el.scrollTop).toBe(150);
  const two = rowsOf(el).find((row) => row.textContent?.includes("two"))!;
  expect(two.getBoundingClientRect().top).toBe(-50);
});

it("lets upward scrolling consume --stream-slack without snapping scrollTop back", async () => {
  useAgents.setState({
    entries: new Map([[task.id, [agent("one"), agent("two"), agent("three"), agent("four"), agent("huge five")]]]),
  });
  const { container } = render(
    <SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />,
  );
  const el = await waitFor(() => {
    const found = container.querySelector<HTMLElement>(`.${styles.conversationRow}`)?.parentElement;
    expect(found).toBeTruthy();
    return found!;
  });
  attachScrollGeometry(el);
  // Content is 400 + 600 = 1000px; scroll to 550 (away from the end).
  el.scrollTop = 600;
  fireEvent.scroll(el);
  fireEvent.wheel(el, { deltaY: -50 });
  el.scrollTop = 550;
  fireEvent.scroll(el);

  // Even a 1px upward trackpad step from the end is not swallowed as browser clamping.
  el.scrollTop = 600;
  fireEvent.wheel(el, { deltaY: 50 });
  fireEvent.scroll(el);
  fireEvent.wheel(el, { deltaY: -1 });
  el.scrollTop = 599;
  fireEvent.scroll(el);
  expect(el.scrollTop).toBe(599);

  // Scroll to 450 ("huge five" at -50px), then "huge five" shrinks from 600px to 100px below.
  el.scrollTop = 450;
  fireEvent.scroll(el);
  act(() => {
    useAgents.setState({
      entries: new Map([[task.id, [agent("one"), agent("two"), agent("three"), agent("four"), agent("five")]]]),
    });
  });
  expect(el.scrollTop).toBe(450);
  expect(slackOf(el)).toBe(350);

  // Scrolling back up consumes slack step by step instead of getting stuck at 450.
  fireEvent.wheel(el, { deltaY: -60 });
  el.scrollTop = 390;
  fireEvent.scroll(el);
  expect(el.scrollTop).toBe(390);
  expect(slackOf(el)).toBe(290);

  fireEvent.wheel(el, { deltaY: -300 });
  el.scrollTop = 90;
  fireEvent.scroll(el);
  expect(el.scrollTop).toBe(90);
  expect(slackOf(el)).toBe(0);
});

it("keeps a collapsing tall row in view instead of pushing all rows above WorkingRow", async () => {
  useAgents.setState({
    tasks: new Map([[task.id, { ...task, status: "running" }]]),
    entries: new Map([[task.id, [agent("one"), agent("two"), agent("three"), agent("four"), agent("huge thought")]]]),
  });
  const { container } = render(
    <SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />,
  );
  const el = await waitFor(() => {
    const found = container.querySelector<HTMLElement>(`.${styles.conversationRow}`)?.parentElement;
    expect(found).toBeTruthy();
    return found!;
  });
  attachScrollGeometry(el);
  // Content is 400 + 600 + 30 (WorkingRow) = 1030px. Scroll to 550 so "huge thought" starts at -150px.
  el.scrollTop = 630;
  fireEvent.scroll(el);
  fireEvent.wheel(el, { deltaY: -80 });
  el.scrollTop = 550;
  fireEvent.scroll(el);

  // "huge thought" (600px, top = -150px) collapses into "compact thought" (30px).
  act(() => {
    useAgents.setState({
      entries: new Map([
        [task.id, [agent("one"), agent("two"), agent("three"), agent("four"), agent("compact thought")]],
      ]),
    });
  });
  const collapsed = rowsOf(el).at(-1)!;
  expect(collapsed.getBoundingClientRect().bottom).toBeGreaterThan(0);
  expect(collapsed.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
});

it("keeps following the end with zero slack after submitting an inline QuestionForm", async () => {
  const entries: AgentEntry[] = [
    agent("one"),
    agent("two"),
    agent("three"),
    agent("four"),
    {
      type: "permission",
      id: 1,
      title: "Which visual style?",
      command: null,
      options: [
        { id: "submit", name: "Submit", kind: "allow_once" },
        { id: "cancel", name: "Cancel", kind: "reject_once" },
      ],
      questions: [
        {
          header: "Question",
          question: "Which visual style?",
          multiSelect: false,
          options: [
            { label: "Layered SVG (Recommended)", description: "Crisp vector layout", preview: null },
            { label: "Hand-drawn", description: "Sketchy strokes", preview: null },
          ],
        },
      ],
      chosen: null,
    },
  ];
  useAgents.setState({
    tasks: new Map([[task.id, { ...task, status: "running" }]]),
    entries: new Map([[task.id, entries]]),
  });
  const { container } = render(
    <SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />,
  );
  const el = await waitFor(() => {
    const found = container.querySelector<HTMLElement>(`.${styles.conversationRow}`)?.parentElement;
    expect(found).toBeTruthy();
    return found!;
  });
  attachScrollGeometry(el);
  // At the bottom of the 400 + 500 + 30 = 930px stream (scrollTop = 530).
  el.scrollTop = 530;
  fireEvent.scroll(el);

  const form = await screen.findByRole("form", { name: "Which visual style?" });
  const radio = within(form).getByRole("radio", { name: /^Layered SVG/ });
  fireEvent.pointerDown(radio);
  fireEvent.click(radio);
  fireEvent.pointerUp(window);

  const submit = within(form).getByRole("button", { name: "Submit" });
  fireEvent.pointerDown(submit);
  await act(async () => {
    fireEvent.click(submit);
  });
  fireEvent.pointerUp(window);
  // Browser dispatches the clamped scroll event after the 500px form shrinks to a compact record.
  fireEvent.scroll(el);

  expect(slackOf(el)).toBe(0);
  // Next streamed reply still follows the end automatically.
  act(() => {
    const current = useAgents.getState().entries.get(task.id)!;
    useAgents.setState({
      entries: new Map([[task.id, [...current, agent("huge follow-up reply")]]]),
    });
  });
  expect(el.scrollTop).toBe(el.scrollHeight - el.clientHeight);
});

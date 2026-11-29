import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEntry, AgentTask } from "@/bindings";

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: {
    agentEntries: async () => ({
      status: "ok",
      data: useAgents.getState().entries.get(task.id) ?? [],
    }),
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
/** Rows stack from the top of the stream: a row whose text says "tall" is 300px, any other 100px. */
const height = (row: Element) => (row.textContent?.includes("tall") ? 300 : 100);
const rowsOf = (el: HTMLElement) => [...el.querySelectorAll(`:scope > .${styles.conversationRow}`)];
const original = Element.prototype.getBoundingClientRect;

beforeEach(() => {
  useAgents.setState({
    loaded: true,
    tasks: new Map([[task.id, task]]),
    entries: new Map([[task.id, [agent("tall one"), agent("two"), agent("three"), agent("four"), agent("five")]]]),
    composers: new Map(),
    focus: null,
  });
  Element.prototype.getBoundingClientRect = function (this: Element) {
    if (scroller && this === scroller) return new DOMRect(0, 0, 600, 400);
    if (scroller && this.parentElement === scroller) {
      let top = -scroller.scrollTop;
      for (const row of rowsOf(scroller)) {
        if (row === this) return new DOMRect(0, top, 600, height(row));
        top += height(row);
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
  scroller = el;
  Object.defineProperty(el, "clientHeight", { value: 400, configurable: true });
  Object.defineProperty(el, "scrollHeight", {
    get: () => rowsOf(el).reduce((sum, row) => sum + height(row), 0),
    configurable: true,
  });
  // Scrolled up from the end: "two" is at the top of the view, 50px of it above.
  fireEvent.wheel(el, { deltaY: -4 });
  el.scrollTop = 350;
  fireEvent.scroll(el);

  // The first row gets 200px shorter above the view.
  act(() => {
    useAgents.setState({
      entries: new Map([[task.id, [agent("one"), agent("two"), agent("three"), agent("four"), agent("five")]]]),
    });
  });
  expect(el.scrollTop).toBe(150);
  const two = rowsOf(el).find((row) => row.textContent?.includes("two"))!;
  expect(two.getBoundingClientRect().top).toBe(-50);
});

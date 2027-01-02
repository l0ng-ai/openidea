import { conversationOf } from "@/test/conversation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AgentEntry, AgentTask } from "@/bindings";
import { useProject } from "@/platform/project";
import { EditorShownProvider, ToolWindowShownProvider } from "@/workbench/contributions";
import { SessionEditor } from "./SessionEditor";
import { textOf, typeIn } from "./composerTesting";
import { SESSION_KIND, sessionKey } from "./model";
import { focusedSession } from "./sessionFocus";
import { disconnect, useAgents } from "./store";
import styles from "./Session.module.css";

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: {
    fsProbe: async () => ({ status: "ok", data: { size: 1, binary: false, tooLarge: false } }),
    agentChanges: async () => ({ status: "ok", data: [] }),
    agentGroupedChanges: async () => ({ status: "ok", data: { uncommitted: [], commits: [] } }),
    vcsBranchInfo: async () => ({ status: "ok", data: { head: "main" } }),
    get agentConversation() {
      return conversationOf(this.agentEntries);
    },
    agentEntries: async () => ({ status: "ok", data: [] }),
  },
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: () => Promise.resolve(() => {}) }),
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ closeInput: vi.fn(), openInput: vi.fn() }),
  toolWindowService: () => ({ show: vi.fn() }),
}));

const TURNS = 60;
/** Hidden for longer than any plausible "a while". */
const LONG_HIDDEN_MS = 10 * 60_000;

const task = (id: string): AgentTask => ({
  id,
  title: id,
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
  capabilities: { rollback: true },
  commands: [],
  usage: null,
  queue: [],
});

/** A request, a run of calls and a reply: what a turn looks like in a real session. */
const history = (turns: number): AgentEntry[] =>
  Array.from({ length: turns }, (_, i): AgentEntry[] => [
    { type: "user", text: `Request ${i}`, attachments: [], sentMs: null },
    ...Array.from({ length: 3 }, (_, k): AgentEntry => ({
      type: "tool",
      id: `tool-${i}-${k}`,
      title: `Read src/file${k}.ts`,
      kind: "read",
      status: "completed",
      locations: [],
      output: null,
      diffs: [],
    })),
    { type: "agent", text: `Reply ${i}` },
  ]).flat();

const input = (id: string) => ({ kind: SESSION_KIND, key: sessionKey(id), data: { task: id } });
const session = (shown: boolean, id = "A") => (
  <EditorShownProvider value={shown}>
    <SessionEditor input={input(id)} />
  </EditorShownProvider>
);
const stream = () => document.querySelector<HTMLDivElement>(`.${styles.stream}`)!;
/** Conversation rows in the DOM, whatever their kind. */
const rows = () => stream().querySelectorAll(`.${styles.conversationRow}`).length;
const nodes = () => stream().getElementsByTagName("*").length;

/** The scroll geometry jsdom lacks: a conversation as tall as its rows. */
function layOut(el: HTMLElement, viewport = 400) {
  Object.defineProperty(el, "clientHeight", { configurable: true, value: viewport });
  Object.defineProperty(el, "scrollHeight", {
    configurable: true,
    get: () => viewport + el.querySelectorAll(`.${styles.conversationRow}`).length * 20,
  });
}

/** Lets the opening batch and every background batch after it paint. */
async function settle(last: string) {
  await screen.findByText("Request 0", {}, { timeout: 10_000 });
  await screen.findByText(last);
}

beforeEach(() => {
  useProject.setState({ settings: null });
  disconnect();
  useAgents.setState({
    loaded: true,
    sessionLocation: "editor",
    homeOpen: false,
    tasks: new Map([task("A")].map((t) => [t.id, t])),
    entries: new Map([["A", history(TURNS)]]),
    external: [],
    externalError: null,
  });
});
afterEach(() => {
  vi.useRealTimers();
});

// Each test renders a long conversation twice and waits up to 10 s for it (`settle`, Find); on a
// loaded CI runner that can pass the default 5 s test timeout before the wait itself gives up.
describe("a kept-alive session tab that stays hidden", { timeout: 30_000 }, () => {
  it.each(["editor", "dock"] as const)(
    "suspends %s search and streaming together, then restores the same query",
    async (host) => {
      const pane = (shown: boolean) => (
        <ToolWindowShownProvider value={host !== "dock" || shown}>
          <EditorShownProvider value={host !== "editor" || shown}>
            <SessionEditor input={input("A")} docked={host === "dock"} />
          </EditorShownProvider>
        </ToolWindowShownProvider>
      );
      vi.stubGlobal("Highlight", Set);
      vi.stubGlobal("CSS", { ...globalThis.CSS, highlights: new Map() });
      const rects = vi
        .spyOn(Range.prototype, "getClientRects")
        .mockImplementation(() => [new DOMRect(0, 0, 20, 12)] as unknown as DOMRectList);
      try {
        useAgents.setState({ entries: new Map([["A", history(2)]]) });
        const view = render(pane(true));
        fireEvent.focusIn(stream());
        act(() => focusedSession()!.openFind());
        const field = await screen.findByLabelText("Find in Conversation");
        fireEvent.change(field, { target: { value: "Request" } });
        await waitFor(() => expect(CSS.highlights.get("agent-find")?.size).toBe(2));
        fireEvent.keyDown(field, { key: "Enter" });
        expect(await screen.findByText("2/2")).toBeInTheDocument();

        view.rerender(pane(false));
        expect(CSS.highlights.size).toBe(0);
        act(() => useAgents.setState({ entries: new Map([["A", history(3)]]) }));
        expect(within(stream()).queryByText("Request 2")).toBeNull();

        view.rerender(pane(true));
        expect(await screen.findByLabelText("Find in Conversation")).toHaveValue("Request");
        await waitFor(() => expect(CSS.highlights.get("agent-find")?.size).toBe(3));
        expect(screen.getByText("2/3")).toBeInTheDocument();
        view.unmount();
        expect(CSS.highlights.size).toBe(0);
      } finally {
        rects.mockRestore();
        vi.unstubAllGlobals();
      }
    },
  );

  it("keeps an unsent edit to an earlier message even after returning to the end", async () => {
    const view = render(session(true));
    await settle("Reply 59");
    layOut(stream());
    const edit = screen.getAllByRole("button", { name: "Edit" })[0]!;
    fireEvent.click(edit);
    const draft = within(stream()).getByRole("textbox", { name: "Message" });
    typeIn(draft, "Unsent revision");
    draft.blur();
    stream().scrollTop = stream().scrollHeight - stream().clientHeight;
    fireEvent.scroll(stream());

    vi.useFakeTimers();
    view.rerender(session(false));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LONG_HIDDEN_MS);
    });
    view.rerender(session(true));
    expect(textOf(within(stream()).getByRole("textbox", { name: "Message" }))).toBe("Unsent revision");
  });

  it("keeps a text selection in the earlier rows while hidden", async () => {
    const view = render(session(true));
    await settle("Reply 59");
    const selection = window.getSelection()!;
    selection.selectAllChildren(screen.getByText("Request 0"));

    vi.useFakeTimers();
    view.rerender(session(false));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LONG_HIDDEN_MS);
    });
    view.rerender(session(true));
    expect(selection.toString()).toBe("Request 0");
    selection.removeAllRanges();
  });

  it("gives back the history it painted behind the tail and is at the latest message when shown again", async () => {
    const view = render(session(true));
    await settle("Reply 59");
    layOut(stream());
    const full = nodes();
    expect(rows()).toBeGreaterThan(150);

    vi.useFakeTimers();
    view.rerender(session(false));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LONG_HIDDEN_MS);
    });
    // The recent tail stays; the earlier turns leave the DOM.
    expect(rows()).toBeLessThan(60);
    expect(nodes()).toBeLessThan(full / 4);
    expect(screen.getByText("Reply 59")).toBeInTheDocument();
    expect(screen.queryByText("Request 0")).toBeNull();

    vi.useRealTimers();
    view.rerender(session(true));
    expect(screen.getByText("Reply 59")).toBeInTheDocument();
    expect(stream().scrollTop).toBe(stream().scrollHeight);
    // Shown again, it paints the history behind the tail again, as when it opened.
    await screen.findByText("Request 0", {}, { timeout: 10_000 });
    expect(stream().scrollTop).toBe(stream().scrollHeight);
    expect(rows()).toBeGreaterThan(150);
  });

  it("keeps the whole window of a tab scrolled up, so its position survives", async () => {
    const view = render(session(true));
    await settle("Reply 59");
    const el = stream();
    layOut(el);
    fireEvent.wheel(el, { deltaY: -200 });
    el.scrollTop = 1000;
    fireEvent.scroll(el);
    const before = rows();

    vi.useFakeTimers();
    view.rerender(session(false));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LONG_HIDDEN_MS);
    });
    expect(rows()).toBe(before);
    expect(screen.getByText("Request 0")).toBeInTheDocument();

    vi.useRealTimers();
    view.rerender(session(true));
    expect(stream().scrollTop).toBe(1000);
  });

  it("stays trimmed while a reply streams in, and shows the reply once shown", async () => {
    const view = render(session(true));
    await settle("Reply 59");
    layOut(stream());
    vi.useFakeTimers();
    view.rerender(session(false));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LONG_HIDDEN_MS);
    });
    const trimmed = rows();
    expect(trimmed).toBeLessThan(60);

    act(() =>
      useAgents.setState({
        entries: new Map([["A", [...history(TURNS), { type: "agent", text: "A late reply" } as AgentEntry]]]),
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LONG_HIDDEN_MS);
    });
    expect(rows()).toBeLessThanOrEqual(trimmed + 1);

    vi.useRealTimers();
    view.rerender(session(true));
    expect(screen.getByText("A late reply")).toBeInTheDocument();
    expect(stream().scrollTop).toBe(stream().scrollHeight);
  });

  it("lets Find in Conversation search the whole history once shown again", async () => {
    const view = render(session(true));
    await settle("Reply 59");
    layOut(stream());
    vi.useFakeTimers();
    view.rerender(session(false));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LONG_HIDDEN_MS);
    });
    expect(screen.queryByText("Request 0")).toBeNull();

    vi.useRealTimers();
    // jsdom has no layout: every range counts as painted.
    vi.spyOn(Range.prototype, "getClientRects").mockImplementation(
      () => [new DOMRect(0, 0, 20, 12)] as unknown as DOMRectList,
    );
    view.rerender(session(true));
    fireEvent.focusIn(stream());
    act(() => focusedSession()!.openFind());
    fireEvent.change(await screen.findByLabelText("Find in Conversation"), { target: { value: "Request 0" } });
    // The one request in the trimmed part of the history is found.
    expect(await screen.findByText("1/1", {}, { timeout: 10_000 })).toBeInTheDocument();
  });

  it("paints earlier messages past folded process runs longer than ENTRY_BATCH on open and after hiding", async () => {
    const toolCalls = (prefix: string, count: number): AgentEntry[] =>
      Array.from({ length: count }, (_, k): AgentEntry => ({
        type: "tool",
        id: `${prefix}-${k}`,
        title: `Read src/file${k}.ts`,
        kind: "read",
        status: "completed",
        locations: [],
        output: null,
        diffs: [],
      }));
    const longRuns: AgentEntry[] = [
      ...history(5),
      { type: "user", text: "Split the PR", attachments: [], sentMs: null },
      ...toolCalls("first-run", 75),
      { type: "agent", text: "Interim update" },
      ...toolCalls("second-run", 75),
    ];
    useAgents.setState({
      tasks: new Map([[task("A").id, { ...task("A"), status: "running" }]]),
      entries: new Map([["A", longRuns]]),
    });

    const view = render(session(true));
    expect(await screen.findByText("Request 0", {}, { timeout: 3_000 })).toBeInTheDocument();
    expect(screen.getByText("Split the PR")).toBeInTheDocument();

    vi.useFakeTimers();
    view.rerender(session(false));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LONG_HIDDEN_MS);
    });
    expect(screen.queryByText("Request 0")).toBeNull();

    vi.useRealTimers();
    view.rerender(session(true));
    expect(await screen.findByText("Request 0", {}, { timeout: 3_000 })).toBeInTheDocument();
    expect(screen.getByText("Split the PR")).toBeInTheDocument();
  });

  it("loads earlier messages past a long process run when scrolled to the top with stick disabled", async () => {
    const longRun: AgentEntry[] = [
      ...history(3),
      { type: "user", text: "Prompt before long run", attachments: [], sentMs: null },
      ...Array.from({ length: 75 }, (_, k): AgentEntry => ({
        type: "tool",
        id: `top-run-${k}`,
        title: `Read src/mod${k}.ts`,
        kind: "read",
        status: "completed",
        locations: [],
        output: null,
        diffs: [],
      })),
      { type: "agent", text: "Tail reply" },
    ];
    useAgents.setState({ entries: new Map([["A", longRun]]) });
    // Suppress background auto-follow after initial render by scrolling away before history finishes.
    const view = render(session(true));
    await settle("Tail reply");
    vi.useFakeTimers();
    view.rerender(session(false));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LONG_HIDDEN_MS);
    });
    expect(screen.queryByText("Request 0")).toBeNull();

    // User switches back while holding pointer down, then scrolls to the top (`stick: false`).
    fireEvent.pointerDown(stream());
    view.rerender(session(true));
    const el = stream();
    layOut(el);
    fireEvent.wheel(el, { deltaY: -120 });
    el.scrollTop = 0;
    fireEvent.scroll(el);
    fireEvent.pointerUp(window);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    vi.useRealTimers();
    expect(await screen.findByText("Request 0", {}, { timeout: 3_000 })).toBeInTheDocument();
    expect(screen.getByText("Prompt before long run")).toBeInTheDocument();
  });

  it("preserves the visible anchor row when rows above grow while hidden behind another tab", async () => {
    const entries: AgentEntry[] = Array.from({ length: 10 }, (_, i) => ({
      type: "agent",
      text: `Row ${i}`,
    }));
    useAgents.setState({ entries: new Map([["A", entries]]) });
    const view = render(session(true));
    const el = stream();
    let rowHeight = 100;
    const viewport = 400;
    let top = 0;
    const rowNodes = () => [...el.querySelectorAll(`:scope > .${styles.conversationRow}`)];
    const totalHeight = () => rowNodes().length * rowHeight;
    Object.defineProperty(el, "clientHeight", { configurable: true, value: viewport });
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: totalHeight });
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => Math.max(0, Math.min(top, Math.max(0, totalHeight() - viewport))),
      set: (next: number) => {
        top = Math.max(0, Math.min(next, Math.max(0, totalHeight() - viewport)));
      },
    });
    const originalRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (this === el) return new DOMRect(0, 0, 600, viewport);
      if (this.parentElement === el && this.classList.contains(styles.conversationRow!)) {
        const idx = rowNodes().indexOf(this);
        if (idx >= 0) return new DOMRect(0, idx * rowHeight - el.scrollTop, 600, rowHeight);
      }
      return originalRect.call(this);
    };
    try {
      // Scroll away from the end so Row 5 sits at -50 px from the top of the viewport.
      fireEvent.wheel(el, { deltaY: -100 });
      el.scrollTop = 550;
      fireEvent.scroll(el);
      const row5 = rowNodes()[5]!;
      expect(row5.getBoundingClientRect().top).toBe(-50);

      // Switch to another tab; while hidden, rows grow taller (as when the window narrows).
      view.rerender(session(false));
      rowHeight = 160;

      // Returning to the tab re-anchors Row 5 at -50 px instead of rolling back.
      view.rerender(session(true));
      expect(el.scrollTop).toBe(850);
      expect(row5.getBoundingClientRect().top).toBe(-50);
    } finally {
      Element.prototype.getBoundingClientRect = originalRect;
    }
  });

  it("ignores hidden scroll clamps and restores position on document visibilitychange", async () => {
    const entries: AgentEntry[] = Array.from({ length: 10 }, (_, i) => ({
      type: "agent",
      text: `Msg ${i}`,
    }));
    useAgents.setState({ entries: new Map([["A", entries]]) });
    render(session(true));
    const el = stream();
    let height = 1000;
    const viewport = 400;
    let top = 600;
    Object.defineProperty(el, "clientHeight", { configurable: true, value: viewport });
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => height });
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (next: number) => {
        top = Math.max(0, Math.min(next, Math.max(0, height - viewport)));
      },
    });
    el.scrollTop = 600;
    fireEvent.scroll(el);

    const visibilityDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");
    let vis: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => vis });
    try {
      // Occlude the native window tab (e.g. switching to another remote project window tab).
      vis = "hidden";
      fireEvent(document, new Event("visibilitychange"));
      // Spurious scroll clamp while hidden must not drop follow-end mode or overwrite saved position.
      el.scrollTop = 200;
      fireEvent.scroll(el);
      height = 1400;

      // Switching back to this window tab restores the end of the conversation.
      vis = "visible";
      fireEvent(document, new Event("visibilitychange"));
      expect(el.scrollTop).toBe(1000);
      expect(useAgents.getState().scrollPositions.get("A")?.stick).toBe(true);
    } finally {
      if (visibilityDescriptor) Object.defineProperty(Document.prototype, "visibilityState", visibilityDescriptor);
      else Reflect.deleteProperty(document, "visibilityState");
    }
  });

  it("does not treat tab-switching shortcuts as user scrolling and preserves position if unmounted while hidden", async () => {
    const entries: AgentEntry[] = Array.from({ length: 10 }, (_, i) => ({
      type: "agent",
      text: `Line ${i}`,
    }));
    useAgents.setState({ entries: new Map([["A", entries]]) });
    const view = render(session(true));
    const el = stream();
    let height = 1000;
    const viewport = 400;
    let top = 600;
    Object.defineProperty(el, "clientHeight", { configurable: true, value: viewport });
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => height });
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (next: number) => {
        top = Math.max(0, Math.min(next, Math.max(0, height - viewport)));
      },
    });
    el.scrollTop = 600;
    fireEvent.scroll(el);

    // Pressing a tab-switching shortcut inside the stream must not arm the 500 ms user-scroll window.
    fireEvent.keyDown(el, { key: "]", metaKey: true, shiftKey: true });
    height = 1200;
    fireEvent.scroll(el);
    expect(el.scrollTop).toBe(800);
    expect(useAgents.getState().scrollPositions.get("A")?.stick).toBe(true);

    // Scroll mid-history, hide the tab, simulate WebKit clamping/resetting scrollTop while hidden, then unmount.
    fireEvent.wheel(el, { deltaY: -200 });
    el.scrollTop = 350;
    fireEvent.scroll(el);
    view.rerender(session(false));
    el.scrollTop = 0;
    fireEvent.scroll(el);
    view.unmount();
    expect(useAgents.getState().scrollPositions.get("A")).toMatchObject({ top: 350, stick: false });
  });

  it("restores only the painted tail slice instead of the whole history when remounting a scrolled-up long session", async () => {
    const longEntries = history(200);
    useAgents.setState({ entries: new Map([["A", longEntries]]) });
    const view = render(session(true));
    await screen.findByText("Reply 199");
    const el = stream();
    layOut(el);
    fireEvent.wheel(el, { deltaY: -200 });
    el.scrollTop = 500;
    fireEvent.scroll(el);

    const firstBefore = Number(el.querySelector("[data-entry-index]")?.getAttribute("data-entry-index"));
    expect(firstBefore).toBeGreaterThan(0);
    view.unmount();

    const remounted = render(session(true));
    await screen.findByText("Reply 199");
    const elAfter = stream();
    const firstAfter = Number(elAfter.querySelector("[data-entry-index]")?.getAttribute("data-entry-index"));
    expect(firstAfter).toBe(firstBefore);
    expect(screen.queryByText("Request 0")).toBeNull();
    remounted.unmount();
  });

  it("caps remounting a scrolled-up long session with no recorded window to the background tail budget", async () => {
    const longEntries = history(200);
    useAgents.setState({
      entries: new Map([["A", longEntries]]),
      scrollPositions: new Map([["A", { top: 400, stick: false }]]),
    });
    const view = render(session(true));
    await screen.findByText("Reply 199");
    const firstMounted = Number(stream().querySelector("[data-entry-index]")?.getAttribute("data-entry-index"));
    expect(firstMounted).toBeGreaterThan(0);
    expect(screen.queryByText("Request 0")).toBeNull();
    view.unmount();
  });
});

/**
 * A streamed chunk changes the last message only: the rows of the history above it must
 * not render again, however long the conversation is.
 */
import { conversationOf } from "@/test/conversation";
import { act, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEntry, AgentEvent, AgentTask } from "@/bindings";
import { useProject } from "@/platform/project";
import { EditorShownProvider } from "@/workbench/contributions";
import { conversationRows } from "./session/conversationRows";
import { SessionEditor } from "./SessionEditor";
import { canUpdateEntryInPlace, SESSION_KIND, sessionKey } from "./model";
import { extractSessionAssets } from "./sessionAssetsModel";
import { connect, disconnect, useAgents } from "./store";

const harness = vi.hoisted(() => ({
  tasks: [] as unknown[],
  /** The agents store only subscribes in the desktop app; nothing else here may take the desktop paths. */
  tauri: false,
  channel: null as null | { onmessage: (event: unknown) => void },
  /** Renders of each agent message by its text, and of each fold by its id. */
  replies: new Map<string, number>(),
  folds: new Map<string, number>(),
}));

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: (event: unknown) => void = () => {};
    constructor() {
      harness.channel = this;
    }
  },
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => harness.tauri,
  commands: {
    agentSubscribe: async () => ({ status: "ok", data: harness.tasks }),
    agentProviders: async () => ({ status: "ok", data: [] }),
    get agentConversation() {
      return conversationOf(this.agentEntries);
    },
    agentEntries: async () => ({ status: "ok", data: [] }),
    agentChanges: async () => ({ status: "ok", data: [] }),
    agentGroupedChanges: async () => ({
      status: "ok",
      data: { uncommitted: [], commits: [] },
    }),
    agentContextUsage: async () => ({
      status: "error",
      error: { kind: "unavailable", message: "none" },
    }),
    vcsBranchInfo: async () => ({ status: "ok", data: { head: "main" } }),
    vcsBranches: async () => ({ status: "ok", data: [] }),
    fsProbe: async () => ({
      status: "ok",
      data: { size: 1, binary: false, tooLarge: false },
    }),
  },
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ closeInput: vi.fn(), openInput: vi.fn() }),
  maybeEditorService: () => ({ activePath: () => null }),
  toolWindowService: () => ({ show: vi.fn() }),
}));
// Counts renders of what the rows paint. The factories run before the imports bind, hence the dynamic import.
vi.mock("./session/conversationRows", async (original) => {
  const actual = await original<typeof import("./session/conversationRows")>();
  return { ...actual, conversationRows: vi.fn(actual.conversationRows) };
});
vi.mock("./sessionAssetsModel", async (original) => {
  const actual = await original<typeof import("./sessionAssetsModel")>();
  return { ...actual, extractSessionAssets: vi.fn(actual.extractSessionAssets) };
});
vi.mock("./AgentReply", async (original) => {
  const { createElement } = await import("react");
  const actual = await original<typeof import("./AgentReply")>();
  return {
    ...actual,
    AgentReply: (props: Parameters<typeof actual.AgentReply>[0]) => {
      harness.replies.set(props.text, (harness.replies.get(props.text) ?? 0) + 1);
      return createElement(actual.AgentReply, props);
    },
  };
});
vi.mock("./session/Folds", async (original) => {
  const { createElement } = await import("react");
  const actual = await original<typeof import("./session/Folds")>();
  return {
    ...actual,
    Fold: (props: Parameters<typeof actual.Fold>[0]) => {
      if (props.id) harness.folds.set(props.id, (harness.folds.get(props.id) ?? 0) + 1);
      return createElement(actual.Fold, props);
    },
  };
});

const task: AgentTask = {
  id: "T",
  title: "T",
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
};
const input = {
  kind: SESSION_KIND,
  key: sessionKey(task.id),
  data: { task: task.id },
};

const user = (text: string): AgentEntry => ({
  type: "user",
  text,
  attachments: [],
  steered: false,
  sentMs: 1000,
  doneMs: 5000,
});

/** Finished turns as agents write them: a question, reasoning, tool calls, a reply. */
function history(turns: number): AgentEntry[] {
  return Array.from({ length: turns }, (_, i): AgentEntry[] => [
    user(`Question ${i}`),
    { type: "thought", text: `Thinking ${i}`, startedMs: 1000 },
    {
      type: "tool",
      id: `read-${i}`,
      title: `Read src/file${i}.ts`,
      kind: "read",
      status: "completed",
      locations: [],
      output: null,
      diffs: [],
      startedMs: 1100,
      endedMs: 1200,
    },
    {
      type: "tool",
      id: `edit-${i}`,
      title: `Edit src/file${i}.ts`,
      kind: "edit",
      status: "completed",
      locations: [],
      output: null,
      diffs: [{ path: `/project/src/file${i}.ts`, added: 2, removed: 1 }],
      startedMs: 1300,
      endedMs: 1400,
    },
    { type: "agent", text: `Reply ${i}` },
  ]).flat();
}

const send = (event: AgentEvent) => act(() => harness.channel!.onmessage(event));

/** Opens a conversation of `turns` finished turns and a new one whose reply starts streaming. */
async function openStreaming(turns: number): Promise<{ stream: (chunks: number) => string; at: number }> {
  const entries = [...history(turns), user("Now?")];
  harness.tasks = [task];
  harness.tauri = true;
  await connect();
  harness.tauri = false;
  useAgents.setState({ entries: new Map([[task.id, entries]]) });
  render(<SessionEditor input={input} />);
  await screen.findByText(`Reply ${turns - 1}`);
  send({
    type: "entry",
    task: task.id,
    subagent: null,
    index: entries.length,
    entry: { type: "agent", text: "" },
  });
  let text = "";
  return {
    /** Index of the streaming reply: what comes next in the conversation follows it. */
    at: entries.length,
    stream(chunks) {
      for (let i = 0; i < chunks; i++) {
        const chunk = `word${i} `;
        send({
          type: "append",
          task: task.id,
          subagent: null,
          index: entries.length,
          from: text.length,
          text: chunk,
        });
        text += chunk;
      }
      return text;
    },
  };
}

beforeEach(() => {
  harness.replies.clear();
  harness.folds.clear();
  harness.channel = null;
  disconnect();
  useProject.setState({ settings: { agents: { smoothText: false } } as never });
});
afterEach(() => {
  disconnect();
  useProject.setState({ settings: null });
});

describe("streaming into a long conversation", () => {
  it.each([{ turns: 5 }, { turns: 40 }])(
    "renders none of the $turns earlier turns again for a chunk",
    async ({ turns }) => {
      useProject.setState({
        settings: { agents: { smoothText: false } } as never,
      });
      const { stream } = await openStreaming(turns);
      // The first chunk opens the streaming message; what follows is the steady state.
      stream(1);
      harness.replies.clear();
      harness.folds.clear();

      const text = stream(20);
      await screen.findByText(/word19$/);

      const renders = (counts: Map<string, number>, keep: (key: string) => boolean) =>
        [...counts].filter(([key]) => keep(key)).map(([key, count]) => `${key}: ${count}`);
      expect({
        earlierReplies: renders(harness.replies, (reply) => reply.startsWith("Reply ")),
        folds: renders(harness.folds, () => true),
      }).toEqual({ earlierReplies: [], folds: [] });
      // The message that grows does render for every chunk: the counters see renders at all.
      expect(harness.replies.get(text)).toBeGreaterThan(0);
    },
  );

  it("keeps the row grouping across streamed chunks after 240 turns", async () => {
    const { stream } = await openStreaming(240);
    stream(1);
    // The latest rail window is mounted, plus at most one 40-entry preload batch.
    expect(screen.getByText("Question 218")).toBeInTheDocument();
    expect(screen.queryByText("Question 200")).toBeNull();
    vi.mocked(conversationRows).mockClear();
    const text = stream(5);
    expect(screen.getByText(text.trim())).toBeInTheDocument();
    expect(conversationRows).not.toHaveBeenCalled();
  }, 15_000);

  it("moves the final reply actions when an empty reply starts receiving text", async () => {
    const { stream, at } = await openStreaming(1);
    stream(1);
    send({ type: "entry", task: task.id, subagent: null, index: at + 1, entry: { type: "agent", text: "" } });
    send({ type: "entry", task: task.id, subagent: null, index: at + 2, entry: user("Next?") });
    const hasActions = (text: string) =>
      within(screen.getByText(text).closest<HTMLElement>("[data-message]")!).queryByRole("button", {
        name: "Copy Markdown",
      });
    expect(hasActions("word0")).toBeInTheDocument();
    send({ type: "append", task: task.id, subagent: null, index: at + 1, from: 0, text: "Final" });
    expect(hasActions("word0")).toBeNull();
    expect(hasActions("Final")).toBeInTheDocument();
  });

  it("still shows what a new turn changes in the turns above it", async () => {
    useProject.setState({ settings: { agents: { smoothText: false } } as never });
    const { stream, at } = await openStreaming(3);
    stream(3);
    send({
      type: "entry",
      task: task.id,
      subagent: null,
      index: at + 1,
      entry: {
        type: "tool",
        id: "late",
        title: "Read late.ts",
        kind: "read",
        status: "completed",
        locations: [],
        output: null,
        diffs: [],
      },
    });
    send({
      type: "entry",
      task: task.id,
      subagent: null,
      index: at + 2,
      entry: { type: "agent", text: "Final answer" },
    });
    const copies = () => screen.getAllByRole("button", { name: "Copy Markdown" }).length;
    // The turn in progress has no actions yet; the three before it do.
    expect(copies()).toBe(3);

    send({ type: "entry", task: task.id, subagent: null, index: at + 3, entry: user("Next?") });

    // The turn that began mid-stream has ended: its reply has actions.
    expect(copies()).toBe(4);
    expect(screen.getByText("Final answer")).toBeInTheDocument();
    expect(screen.getByText("Next?")).toBeInTheDocument();
  });

  it("still shows an earlier edit that arrives while a reply streams", async () => {
    useProject.setState({ settings: { agents: { smoothText: false } } as never });
    const { stream } = await openStreaming(3);
    stream(3);
    const added = () => within(document.body).queryAllByText("+7").length;
    expect(added()).toBe(0);

    // Turn 1's edit (index 8) is rewritten, and so is the reply of turn 2 (index 14).
    send({
      type: "entry",
      task: task.id,
      subagent: null,
      index: 8,
      entry: {
        type: "tool",
        id: "edit-1",
        title: "Edit src/file1.ts",
        kind: "edit",
        status: "completed",
        locations: [],
        output: null,
        diffs: [{ path: "/project/src/file1.ts", added: 7, removed: 1 }],
      },
    });
    send({
      type: "entry",
      task: task.id,
      subagent: null,
      index: 14,
      entry: { type: "agent", text: "Reply 2, revised" },
    });

    expect(await screen.findByText("Reply 2, revised")).toBeInTheDocument();
    expect(added()).toBe(1);
    expect(screen.getByText("Reply 1")).toBeInTheDocument();
  });

  it("updates running tool entries in place without cloning entries or regrouping in a 5-turn 222-tool session", async () => {
    // 5 turns with ~44 tool calls each = 220 finished tool calls, plus 2 live tool calls (222 total).
    const heavyHistory: AgentEntry[] = Array.from({ length: 5 }, (_, t): AgentEntry[] => [
      user(`Turn ${t}`),
      { type: "thought", text: `Plan ${t}`, startedMs: 1000 + t * 10_000 },
      ...Array.from({ length: 44 }, (_, c): AgentEntry => ({
        type: "tool",
        id: `t${t}-c${c}`,
        title: `Read src/mod${t}/file${c}.ts`,
        kind: "read",
        status: "completed",
        locations: [],
        output: null,
        diffs: [],
        startedMs: 1100 + t * 10_000 + c * 10,
        endedMs: 1105 + t * 10_000 + c * 10,
      })),
      { type: "agent", text: `Reply ${t}` },
    ]).flat();
    const runningIndex = heavyHistory.length + 1;
    const entries: AgentEntry[] = [
      ...heavyHistory,
      user("Continue"),
      {
        type: "tool",
        id: "live-221",
        title: "Run cargo test",
        kind: "execute",
        status: "pending",
        locations: [],
        output: null,
        diffs: [],
        startedMs: 90_000,
      },
      {
        type: "tool",
        id: "live-222",
        title: "Run pnpm test",
        kind: "execute",
        status: "pending",
        locations: [],
        output: null,
        diffs: [],
        startedMs: 90_100,
      },
    ];
    harness.tasks = [task];
    harness.tauri = true;
    await connect();
    harness.tauri = false;
    useAgents.setState({ entries: new Map([[task.id, entries]]) });
    render(<SessionEditor input={input} />);
    await screen.findByText("Reply 4");

    const entriesBefore = useAgents.getState().entries.get(task.id);
    harness.replies.clear();
    harness.folds.clear();
    vi.mocked(conversationRows).mockClear();
    vi.mocked(extractSessionAssets).mockClear();

    // Status transitions + streamed tool output on the active tool calls must stay in place.
    send({
      type: "entry",
      task: task.id,
      subagent: null,
      index: runningIndex,
      entry: {
        ...(entries[runningIndex] as Extract<AgentEntry, { type: "tool" }>),
        status: "running",
      },
    });
    for (let i = 0; i < 15; i++) {
      send({
        type: "toolOutput",
        task: task.id,
        subagent: null,
        index: runningIndex,
        from: i * 10,
        text: `line ${String(i).padStart(2, "0")}..\n`,
      });
    }
    send({
      type: "entry",
      task: task.id,
      subagent: null,
      index: runningIndex,
      entry: {
        ...(entries[runningIndex] as Extract<AgentEntry, { type: "tool" }>),
        status: "completed",
        endedMs: 91_000,
      },
    });

    expect(useAgents.getState().entries.get(task.id)).toBe(entriesBefore);
    expect(conversationRows).not.toHaveBeenCalled();
    expect(extractSessionAssets).not.toHaveBeenCalled();
    expect([...harness.replies.keys()].filter((k) => k.startsWith("Reply "))).toEqual([]);
    // Only the active process run fold may re-render; none of the 5 earlier turn folds may re-render.
    const earlierFolds = [...harness.folds.keys()].filter((id) => id !== `run:${runningIndex}`);
    expect(earlierFolds).toEqual([]);

    // Appending a brand-new tool call (223rd) still must not re-render earlier turns' replies or folds.
    harness.replies.clear();
    harness.folds.clear();
    send({
      type: "entry",
      task: task.id,
      subagent: null,
      index: entries.length,
      entry: {
        type: "tool",
        id: "live-223",
        title: "Read src/final.ts",
        kind: "read",
        status: "running",
        locations: [],
        output: null,
        diffs: [],
        startedMs: 92_000,
      },
    });
    expect([...harness.replies.keys()].filter((k) => k.startsWith("Reply "))).toEqual([]);
    expect([...harness.folds.keys()].filter((id) => id !== `run:${runningIndex}`)).toEqual([]);
  });

  it("throttles session asset scans while chunks stream and scans when the turn finishes", async () => {
    const { stream } = await openStreaming(5);
    stream(1);
    vi.mocked(extractSessionAssets).mockClear();

    stream(20);
    expect(extractSessionAssets).not.toHaveBeenCalled();

    // Finishing the turn triggers an immediate asset scan with the latest text.
    send({ type: "task", task: { ...task, status: "ready" } });
    expect(extractSessionAssets).toHaveBeenCalledTimes(1);
  });

  it("classifies which entry updates can mutate in place", () => {
    const baseTool: Extract<AgentEntry, { type: "tool" }> = {
      type: "tool",
      id: "cmd-1",
      title: "Run tests",
      kind: "execute",
      status: "running",
      locations: [],
      output: null,
      diffs: [],
      startedMs: 1000,
    };
    expect(canUpdateEntryInPlace(baseTool, { ...baseTool, status: "completed", endedMs: 2000, output: "ok" })).toBe(
      true,
    );
    expect(canUpdateEntryInPlace(baseTool, { ...baseTool, status: "failed", endedMs: 2000 })).toBe(false);
    expect(
      canUpdateEntryInPlace(baseTool, {
        ...baseTool,
        diffs: [{ path: "/project/a.ts", added: 1, removed: 0 }],
      }),
    ).toBe(false);
    expect(canUpdateEntryInPlace(baseTool, { ...baseTool, locations: ["/project/a.ts"] })).toBe(false);
    expect(canUpdateEntryInPlace({ type: "agent", text: "hi" }, { type: "agent", text: "hi there" })).toBe(true);
    expect(
      canUpdateEntryInPlace(
        { type: "agent", text: "hi", sentMs: 100 },
        { type: "agent", text: "hi there", sentMs: 100 },
      ),
    ).toBe(true);
    expect(
      canUpdateEntryInPlace(
        { type: "agent", text: "hi", sentMs: 100 },
        { type: "agent", text: "hi there", sentMs: 200 },
      ),
    ).toBe(false);
    expect(canUpdateEntryInPlace({ type: "agent", text: "" }, { type: "agent", text: "hi" })).toBe(false);
    expect(
      canUpdateEntryInPlace(
        { type: "thought", text: "a", startedMs: 100 },
        { type: "thought", text: "ab", startedMs: 100 },
      ),
    ).toBe(true);
    expect(
      canUpdateEntryInPlace(
        { type: "thought", text: "a", startedMs: 100 },
        { type: "thought", text: "ab", startedMs: 200 },
      ),
    ).toBe(false);
  });

  it("does not re-render finished replies when switching away from and back to a kept-alive tab", async () => {
    useProject.setState({ settings: { agents: { smoothText: true } } as never });
    const entries = history(10);
    harness.tasks = [{ ...task, status: "ready" }];
    harness.tauri = true;
    await connect();
    harness.tauri = false;
    useAgents.setState({ entries: new Map([[task.id, entries]]) });

    const { rerender } = render(
      <EditorShownProvider value={true}>
        <SessionEditor input={input} />
      </EditorShownProvider>,
    );
    await screen.findByText("Reply 9");

    harness.replies.clear();
    rerender(
      <EditorShownProvider value={false}>
        <SessionEditor input={input} />
      </EditorShownProvider>,
    );
    rerender(
      <EditorShownProvider value={true}>
        <SessionEditor input={input} />
      </EditorShownProvider>,
    );
    expect([...harness.replies.entries()]).toEqual([]);
  });
});

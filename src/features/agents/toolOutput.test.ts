import { conversationOf } from "@/test/conversation";
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEntry, AgentEvent, AgentTask } from "@/bindings";
import { deferred } from "@/test/deferred";
import { withPage, firstEntry } from "./historyPage";
import { entriesKey, turnNumbers, replyTurns } from "./model";
import { connect, disconnect, loadEarlierEntries, loadEntries, useAgents } from "./store";

const backend = vi.hoisted(() => ({
  channel: null as { onmessage: (event: AgentEvent) => void } | null,
  entries: vi.fn(),
  page: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = () => {};
  },
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: {
    agentSubscribe: async (channel: typeof backend.channel) => {
      backend.channel = channel;
      return { status: "ok", data: [task] };
    },
    agentProviders: async () => ({ status: "ok", data: [] }),
    agentEntriesMobile: backend.page,
    get agentConversation() {
      return conversationOf(this.agentEntries);
    },
    agentEntries: async () => ({ status: "ok", data: await backend.entries() }),
  },
}));

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ openTabs: () => [] }),
}));

const task: AgentTask = {
  id: "one",
  title: "one",
  status: "running",
  provider: "codex",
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
const call = (output: string | null, status: "running" | "completed" = "running"): AgentEntry => ({
  type: "tool",
  id: "build",
  title: "cargo build",
  kind: "execute",
  status,
  locations: [],
  output,
  diffs: [],
  startedMs: 1,
  endedMs: null,
});
const emit = (event: AgentEvent) => backend.channel!.onmessage(event);
const entry = (index: number, e: AgentEntry): AgentEvent => ({
  type: "entry",
  task: "one",
  subagent: null,
  index,
  entry: e,
});
const more = (index: number, from: number, text: string): AgentEvent => ({
  type: "toolOutput",
  task: "one",
  subagent: null,
  index,
  from,
  text,
});
const shown = () => useAgents.getState().entries.get(entriesKey("one", null));
const output = () => {
  const tool = shown()?.[1];
  return tool?.type === "tool" ? tool.output : undefined;
};

beforeEach(async () => {
  disconnect();
  backend.entries.mockReset();
  backend.entries.mockResolvedValue([{ type: "user", text: "build it", attachments: [] }]);
  await connect();
  await loadEntries("one");
});

describe("a running tool's output", () => {
  it("grows by what each event adds, and the last entry settles it", () => {
    emit(entry(1, call("$ cargo build")));
    emit(more(1, 13, "\nCompiling é"));
    emit(more(1, 25, " 👋\nDone"));
    expect(shown()![1]).toEqual(call("$ cargo build\nCompiling é 👋\nDone"));
    emit(entry(1, call("$ cargo build\nCompiling é 👋\nDone\n", "completed")));
    expect(shown()![1]).toEqual(call("$ cargo build\nCompiling é 👋\nDone\n", "completed"));
  });

  it("starts from nothing when the call had no output yet", () => {
    emit(entry(1, call(null)));
    emit(more(1, 0, "first"));
    expect(output()).toBe("first");
  });

  it("takes text it already holds once, and loads the conversation again when it misses some", async () => {
    emit(entry(1, call("abc")));
    emit(more(1, 0, "abc"));
    expect(output()).toBe("abc");
    backend.entries.mockResolvedValue([{ type: "user", text: "build it", attachments: [] }, call("abcdef")]);
    emit(more(1, 5, "g"));
    await vi.waitFor(() => expect(output()).toBe("abcdef"));
    expect(backend.entries).toHaveBeenCalledTimes(2);
  });

  it("lands on a copy that loads while the output streams", async () => {
    const read = deferred<AgentEntry[]>();
    backend.entries.mockReturnValue(read.promise);
    useAgents.setState({ entries: new Map(), entryLoads: new Map() });
    const loading = loadEntries("one");
    emit(more(1, 3, "def"));
    emit(more(1, 6, "ghi"));
    read.resolve([{ type: "user", text: "build it", attachments: [] }, call("abcdef")]);
    await loading;
    expect(output()).toBe("abcdefghi");
  });
});

it("keeps absolute tool, prompt and rollback indices on a phone page", () => {
  const tail = withPage([shown()![0]!, call(null)], {
    start: 40,
    earlier: [
      [0, "one"],
      [22, "two"],
    ],
  });
  useAgents.setState({ entries: new Map([["one", tail]]) });
  emit(more(41, 0, "result"));
  emit(entry(42, { type: "agent", text: "done" }));
  expect(output()).toBe("result");
  expect(turnNumbers(shown()!).get(0)).toBe(2);
  expect(replyTurns(shown()!).get(2)?.turn).toBe(2);
  emit({ type: "truncated", task: "one", length: 41 });
  expect(shown()).toHaveLength(1);
  expect(firstEntry(shown())).toBe(40);
});

it("keeps new replies received while prepending an older phone page", async () => {
  const tail = withPage([shown()![0]!, call(null)], { start: 1, earlier: [] });
  useAgents.setState({ entries: new Map([["one", tail]]) });
  const older = { type: "agent", text: "prior" };
  const request = deferred<void>();
  backend.page.mockImplementationOnce(async () => {
    await request.promise;
    return {
      status: "ok",
      data: { start: 0, earlier: [], entries: gzipSync(JSON.stringify([older])).toString("base64"), images: [] },
    };
  });
  const loading = loadEarlierEntries("one", null);
  emit(more(2, 0, "output"));
  emit(entry(3, { type: "agent", text: "done" }));
  request.resolve();
  await loading;
  expect(shown()).toEqual([older, tail[0], call("output"), { type: "agent", text: "done" }]);
  expect(firstEntry(shown())).toBe(0);
});

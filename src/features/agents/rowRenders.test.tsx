import { conversationOf } from "@/test/conversation";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import type { AgentEntry, AgentEvent, AgentTask } from "@/bindings";
import { SessionEditor } from "./SessionEditor";
import { SESSION_KIND, sessionKey } from "./model";
import { connect, disconnect, useAgents } from "./store";

const backend = vi.hoisted(() => ({
  channel: null as { onmessage: (event: AgentEvent) => void } | null,
  tasks: [] as AgentTask[],
  entries: [] as AgentEntry[],
  replies: 0,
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
      return { status: "ok", data: backend.tasks };
    },
    agentProviders: async () => ({ status: "ok", data: [] }),
    agentCommands: async () => ({ status: "ok", data: [] }),
    agentChanges: async () => ({ status: "ok", data: [] }),
    agentGroupedChanges: async () => ({ status: "ok", data: { uncommitted: [], commits: [] } }),
    get agentConversation() {
      return conversationOf(this.agentEntries);
    },
    agentEntries: async () => ({ status: "ok", data: backend.entries }),
    vcsBranchInfo: async () => ({ status: "ok", data: { head: "main" } }),
    vcsRemotes: async () => ({ status: "ok", data: [] }),
  },
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: () => Promise.resolve(() => {}) }),
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ closeInput: vi.fn(), openInput: vi.fn(), openTabs: () => [] }),
  toolWindowService: () => ({ show: vi.fn() }),
}));
vi.mock("./AgentReply", async (original) => {
  const reply = await original<typeof import("./AgentReply")>();
  return {
    ...reply,
    AgentReply: (props: Parameters<typeof reply.AgentReply>[0]) => {
      backend.replies++;
      return reply.AgentReply(props);
    },
  };
});

const TURNS = 10;
const task: AgentTask = {
  id: "one",
  title: "one",
  provider: "claude",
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
  capabilities: { fork: true, rollback: true, steer: true },
};
const update = (changes: Partial<AgentTask>) =>
  act(() =>
    backend.channel!.onmessage({ type: "task", task: { ...useAgents.getState().tasks.get("one")!, ...changes } }),
  );

beforeEach(async () => {
  disconnect();
  backend.tasks = [task];
  backend.entries = Array.from({ length: TURNS }, (_, i): AgentEntry[] => [
    { type: "user", text: `Question ${i}`, attachments: [], sentMs: null },
    { type: "agent", text: `Answer ${i}` },
  ]).flat();
  useAgents.setState({ sessionLocation: "editor" });
  await connect();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  render(<SessionEditor input={{ kind: SESSION_KIND, key: sessionKey("one"), data: { task: "one" } }} />);
  expect(await screen.findByText(`Answer ${TURNS - 1}`)).toBeInTheDocument();
  backend.replies = 0;
});
afterEach(() => {
  disconnect();
  vi.useRealTimers();
});

it("renders no reply again for a task update that changes nothing the rows show", () => {
  update({ usage: { used: 1200, size: 200_000, cost: null }, updatedMs: 1, capabilities: { ...task.capabilities } });
  expect(backend.replies).toBe(0);
});

it("renders the replies again when the task's status changes", () => {
  update({ status: "ready" });
  expect(backend.replies).toBeGreaterThan(0);
});

import { afterEach, expect, it, vi } from "vitest";
import type { AgentTask } from "@/bindings";
import type { EditorInput } from "@/workbench/contributions";
import { useContributions } from "@/workbench/contributions";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { activate } from "./index";
import { CHANGES_KIND, COMPARE_KIND, SESSION_KIND } from "./model";
import { disconnect, useAgents } from "./store";

const renamed = vi.hoisted(() => vi.fn(async () => ({ status: "ok" as const, data: null })));
const renamedBatch = vi.hoisted(() => vi.fn(async () => ({ status: "ok" as const, data: null })));

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => false,
    commands: { ...real.commands, agentRename: renamed, agentRenameBatch: renamedBatch },
  };
});

const input: EditorInput = { kind: SESSION_KIND, key: "agent:task-1", data: { task: "task-1" } };
const compareInput: EditorInput = {
  kind: COMPARE_KIND,
  key: "agent-compare:batch-1",
  data: { batchId: "batch-1", title: "Fallback comparison" },
};

afterEach(() => {
  renamed.mockClear();
  renamedBatch.mockClear();
  disconnect();
  useProject.setState({ project: null, settings: null });
});

it("renames an agent session tab through the task, including a blank name", async () => {
  useProject.setState({ project: null, settings: null });
  const dispose = activate();
  try {
    const session = useContributions.getState().editorKinds.get(SESSION_KIND);
    const changes = useContributions.getState().editorKinds.get(CHANGES_KIND);
    expect(session?.rename).toEqual(expect.any(Function));
    expect(changes?.rename).toBeUndefined();

    await session!.rename!(input, "Notes");
    await session!.rename!(input, "");
    expect(renamed).toHaveBeenNthCalledWith(1, "task-1", "Notes");
    expect(renamed).toHaveBeenNthCalledWith(2, "task-1", "");
    expect(commands.agentRename).toBe(renamed);
  } finally {
    dispose();
  }
});

it("renames a model comparison tab using the raw batch title and agentRenameBatch", async () => {
  useProject.setState({ project: null, settings: null });
  const attempt: AgentTask = {
    id: "att-1",
    title: "Observability plan",
    provider: "claude",
    model: null,
    status: "ready",
    isolation: "worktree",
    cwd: "/repo",
    branch: null,
    base: null,
    baseCommit: null,
    error: null,
    createdMs: 1,
    updatedMs: 1,
    config: [],
    commands: [],
    usage: null,
    queue: [],
    batch: { id: "batch-1", role: "attempt", index: 0, count: 2, label: "Claude" },
  };
  const dispose = activate();
  useAgents.setState({ tasks: new Map([[attempt.id, attempt]]) });
  try {
    const compare = useContributions.getState().editorKinds.get(COMPARE_KIND);
    expect(compare?.rename).toEqual(expect.any(Function));
    expect(compare?.renameInitial?.(compareInput)).toBe("Observability plan");
    expect(compare?.title(compareInput)).toBe("Compare: Observability plan");

    await compare!.rename!(compareInput, "Metrics architecture");
    await compare!.rename!(compareInput, "");
    expect(renamedBatch).toHaveBeenNthCalledWith(1, "batch-1", "Metrics architecture");
    expect(renamedBatch).toHaveBeenNthCalledWith(2, "batch-1", "");
    expect(commands.agentRenameBatch).toBe(renamedBatch);
  } finally {
    dispose();
  }
});

import { afterEach, expect, it, vi } from "vitest";
import type { EditorInput } from "@/workbench/contributions";
import { useContributions } from "@/workbench/contributions";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { activate } from "./index";
import { CHANGES_KIND, SESSION_KIND } from "./model";

const renamed = vi.hoisted(() => vi.fn(async () => ({ status: "ok" as const, data: null })));

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => false, commands: { ...real.commands, agentRename: renamed } };
});

const input: EditorInput = { kind: SESSION_KIND, key: "agent:task-1", data: { task: "task-1" } };

afterEach(() => {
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

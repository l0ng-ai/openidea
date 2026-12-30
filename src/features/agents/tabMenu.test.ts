import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentTask } from "@/bindings";
import { useProject } from "@/platform/project";
import { menuGroupItems, type EditorInput } from "@/workbench/contributions";
import { resolveMenuItems } from "@/ui";
import { activate } from "./index";
import { HOME_KEY, HOME_KIND, SESSION_KIND } from "./model";
import { disconnect, useAgents } from "./store";
import { taskMenu } from "./taskActions";

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => false };
});

const task = {
  id: "t1",
  title: "Alpha",
  provider: "claude",
  status: "done",
  capabilities: { fork: true },
} as unknown as AgentTask;

const session = (id: string): EditorInput => ({ kind: SESSION_KIND, key: id, data: { task: id } });
const submenu = (input: EditorInput) => {
  const item = resolveMenuItems(menuGroupItems("editorTab", { paths: [], input })).find((i) => i.label === "Task");
  return item?.submenu;
};

let dispose: () => void;
beforeEach(() => {
  useProject.setState({ project: null, settings: null });
  dispose = activate() as () => void;
  useAgents.setState({ tasks: new Map([[task.id, task]]) });
});
afterEach(() => {
  dispose();
  disconnect();
  useAgents.setState({ tasks: new Map() });
});

it("offers the Agents tool window's task menu on the task's editor tab", () => {
  const labels = resolveMenuItems(submenu(session("t1"))!).map((i) => i.label);
  expect(labels).toEqual(resolveMenuItems(taskMenu([task])).map((i) => i.label));
  expect(labels).toEqual(expect.arrayContaining(["Rename…", "Fork", "Show Changes", "Archive"]));
});

it("adds nothing for a deleted task or another agent tab", () => {
  expect(submenu(session("gone"))).toBeUndefined();
  expect(submenu({ kind: HOME_KIND, key: HOME_KEY, data: {} })).toBeUndefined();
});

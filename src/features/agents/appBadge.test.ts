import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentTask } from "@/bindings";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { watchAppBadge } from "./appBadge";
import { useAgents } from "./storeState";

const shell = vi.hoisted(() => ({ aux: false, set: vi.fn() }));

vi.mock("@/platform/auxWindow", async (original) => ({
  ...(await original<typeof import("@/platform/auxWindow")>()),
  auxiliaryWindow: () => (shell.aux ? { kind: "editor", parent: "main" } : null),
}));

vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      windowSetWaitingAgentTasks: async (tasks: string[]) => {
        await shell.set(tasks);
        return { status: "ok" as const, data: null };
      },
    },
  };
});

const task = (id: string, fields: Partial<AgentTask> = {}) => ({ id, status: "ready", ...fields }) as AgentTask;
const show = (tasks: AgentTask[], unread: string[] = []) =>
  useAgents.setState({ tasks: new Map(tasks.map((t) => [t.id, t])), unread: new Set(unread) });
const setting = (value?: boolean) =>
  useProject.setState({
    settings: { notifications: value === undefined ? {} : { showAgentTasksOnAppIcon: value } } as never,
  });
const reports = () => shell.set.mock.calls.map(([tasks]) => tasks);

const settled = () => new Promise((resolve) => setTimeout(resolve));

const initialPlatform = usePlatform.getState();
let unwatch = () => {};
const watch = () => {
  unwatch = watchAppBadge();
};

beforeEach(() => {
  shell.aux = false;
  shell.set.mockReset().mockResolvedValue(undefined);
  usePlatform.setState({ appBadge: true });
  useProject.setState({ project: { root: "/project", name: "project", trusted: true } } as never);
  setting();
  show([]);
});

afterEach(() => {
  unwatch();
  usePlatform.setState(initialPlatform);
});

it("reports the tasks that need input, were interrupted or have an unread reply", () => {
  show(
    [
      task("asks", { status: "needsInput" }),
      task("interrupted", { interrupted: true } as never),
      task("unread"),
      task("read"),
      task("running", { status: "running" }),
    ],
    ["unread"],
  );
  watch();
  expect(reports()).toEqual([["asks", "interrupted", "unread"]]);
});

it("reports once at the start, also when nothing waits, so a reloaded page clears its old tasks", async () => {
  watch();
  await settled();
  useProject.setState({ opening: true });
  useProject.setState({ opening: false });
  expect(reports()).toEqual([[]]);
});

it("follows the tasks and does not repeat itself while a reply streams", () => {
  watch();
  show([task("one", { status: "running" })]);
  useAgents.setState({ entries: new Map() });
  show([task("one", { status: "running", title: "Renamed" })]);
  expect(reports()).toEqual([[]]);
  show([task("one")], ["one"]);
  show([task("one")]);
  expect(reports()).toEqual([[], ["one"], []]);
});

it("reports nothing with the setting off or without a project", () => {
  show([task("one")], ["one"]);
  watch();
  setting(false);
  setting(true);
  useProject.setState({ project: null });
  expect(reports()).toEqual([["one"], [], ["one"], []]);
});

it("says nothing where the icon cannot show a number, and starts once it is known that it can", () => {
  usePlatform.setState({ appBadge: false });
  show([task("one")], ["one"]);
  watch();
  expect(reports()).toEqual([]);
  usePlatform.setState({ appBadge: true });
  expect(reports()).toEqual([["one"]]);
});

it("leaves an auxiliary window's tasks to its project window", () => {
  shell.aux = true;
  show([task("one")], ["one"]);
  watch();
  expect(reports()).toEqual([]);
});

it("reports again after a failed report", async () => {
  shell.set.mockRejectedValueOnce(new Error("no window"));
  show([task("one")], ["one"]);
  watch();
  await settled();
  useProject.setState({ opening: true });
  useProject.setState({ opening: false });
  expect(reports()).toEqual([["one"], ["one"]]);
});

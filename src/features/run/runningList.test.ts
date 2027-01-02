import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { setContext } from "@/platform/context";
import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useContextMenuStore } from "@/ui";
import {
  provideToolWindowService,
  useDebugRunSessions,
  type DebugRunSession,
  type DebugServiceSession,
} from "@/workbench/contributions";
import { activate } from "./index";
import { resetRuns, useRun, type RunSession } from "./store";

const config = (id: string, over: Partial<RunConfig> = {}): RunConfig => ({
  id,
  name: id,
  kind: "shell",
  command: "sleep",
  args: ["60"],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
  ...over,
});
const run = (c: RunConfig, runId: number, status: RunSession["status"] = "running"): RunSession => ({
  id: `run:${c.id}`,
  config: c,
  runId,
  status,
  exitCode: null,
  startedAt: runId,
  endedAt: null,
  stdinClosed: false,
});
const debug = (c: RunConfig): DebugRunSession => ({
  id: 1,
  configId: c.id,
  config: c,
  name: c.name,
  startedAt: 2,
  paused: false,
  rerun: null,
  stop: vi.fn(),
  resume: vi.fn(),
  show: vi.fn(),
});

const show = vi.fn();
let dispose: () => void;
beforeEach(() => {
  show.mockClear();
  provideToolWindowService({ show, hide: vi.fn(), isVisible: () => false } as never);
  useProject.setState({ project: null });
  resetRuns();
  useRun.setState({ configs: [], sessions: [], activeSession: null, loaded: true });
  useDebugRunSessions.setState({ sessions: [], serviceSessions: [] });
  useContextMenuStore.setState({ menu: null });
  setContext("projectOpen", true);
  dispose = activate();
});
afterEach(() => {
  dispose();
  useContextMenuStore.setState({ menu: null });
  useDebugRunSessions.setState({ sessions: [], serviceSessions: [] });
});

const enabled = () => isActionEnabled(getAction("run.showRunningList")!);
async function rows() {
  await executeAction("run.showRunningList");
  const items = useContextMenuStore.getState().menu?.items ?? [];
  return items.flatMap((i) => ("run" in i && i.run ? [{ label: i.label, icon: i.icon, choose: i.run }] : []));
}

it("lists the live Run and Debug sessions and shows the chosen run's tab", async () => {
  const [web, api, done] = [config("web"), config("api"), config("done")];
  useRun.setState({
    sessions: [run(web, 1), run(done, 2, "finished"), run(api, 3, "stopping")],
    activeSession: "run:done",
  });
  const session = debug(config("worker"));
  useDebugRunSessions.setState({ sessions: [session] });

  const list = await rows();
  expect(list.map((r) => [r.label, r.icon])).toEqual([
    ["web", "run"],
    ["api", "run"],
    ["worker", "debug"],
  ]);
  list[0]!.choose();
  expect(useRun.getState().activeSession).toBe("run:web");
  expect(show).toHaveBeenCalledExactlyOnceWith("run", true);
  expect(session.show).not.toHaveBeenCalled();

  list[2]!.choose();
  expect(session.show).toHaveBeenCalledOnce();
  expect(useRun.getState().sessions.every((s) => !s.stopped)).toBe(true);
  expect(session.stop).not.toHaveBeenCalled();
});

it("lists a single process instead of acting on it", async () => {
  useRun.setState({ sessions: [run(config("web"), 1)] });
  expect((await rows()).map((r) => r.label)).toEqual(["web"]);
  expect(show).not.toHaveBeenCalled();
});

it("lists a run with an attached debugger once, as Debug", async () => {
  const web = config("web");
  useRun.setState({ sessions: [run(web, 7)] });
  const attached: DebugServiceSession = {
    id: 1,
    config: web,
    startedAt: 2,
    status: "running",
    processId: 7,
    rerun: null,
    stop: async () => {},
    show: () => {},
  };
  useDebugRunSessions.setState({ sessions: [debug(web)], serviceSessions: [attached] });
  expect((await rows()).map((r) => [r.label, r.icon])).toEqual([["web", "debug"]]);
});

it("names the module of same-named configurations", async () => {
  const web = config("web", { name: "App", module: "web" });
  const rest = config("rest", { name: "App", module: "rest" });
  useRun.setState({ configs: [web, rest], sessions: [run(web, 1)] });
  useDebugRunSessions.setState({ sessions: [debug(rest)] });
  expect((await rows()).map((r) => r.label)).toEqual(["App (web)", "App (rest)"]);
});

it("does nothing for a run whose tab was closed while the list was open", async () => {
  useRun.setState({ sessions: [run(config("web"), 1)] });
  const [row] = await rows();
  useRun.setState({ sessions: [], activeSession: null });
  row!.choose();
  expect(useRun.getState().activeSession).toBeNull();
  expect(show).not.toHaveBeenCalled();
});

it("is enabled only while something runs", async () => {
  expect(enabled()).toBe(false);
  useRun.setState({ sessions: [run(config("done"), 1, "finished")] });
  expect(enabled()).toBe(false);
  useRun.setState({ sessions: [run(config("web"), 1)] });
  expect(enabled()).toBe(true);
  useRun.setState({ sessions: [] });
  useDebugRunSessions.setState({ sessions: [debug(config("worker"))] });
  expect(enabled()).toBe(true);
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, RunConfig } from "@/platform/ipc";

const ipc = vi.hoisted(() => ({
  runStart: vi.fn(async (_config: RunConfig) => ({ status: "ok", data: { id: 7, pty: false } })),
  runStop: vi.fn(async () => ({ status: "ok", data: null })),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ listen: async () => () => {} }),
}));

import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import {
  provideNotificationService,
  provideToolWindowService,
  type ToolWindowService,
} from "@/workbench/contributions";
import { activate } from "./index";
import { adoptTemporary, closeSession, rerunSession, resetRuns, useRun } from "./store";

const saved: RunConfig = {
  id: "maven:goal:shop-server/pom.xml:install",
  name: "shop [install]",
  kind: "maven",
  command: "mvn",
  args: ["install", "-DskipTests"],
  cwd: "shop-server",
  env: { SHOP: "saved" },
  detected: false,
  isTest: false,
  debugAdapter: null,
};

const goal = (args: string[]) => ({ ...saved, env: {}, args });
const toolWindowArg = (config: RunConfig) => ({ config, temporary: true, select: false, mavenGoal: true });

describe("profiles on Maven tool-window launches", () => {
  let dispose: () => void;

  beforeEach(() => {
    vi.clearAllMocks();
    useProject.setState({ settings: null, project: { root: "/repo", trusted: true } as ProjectInfo });
    setContext("projectOpen", true);
    provideNotificationService({ notify: vi.fn() });
    provideToolWindowService({ show: vi.fn(), isVisible: () => true } as unknown as ToolWindowService);
    dispose = activate();
  });

  afterEach(() => {
    dispose();
    resetRuns();
    setContext("projectOpen", false);
  });

  const setSaved = (config: RunConfig) => useRun.setState({ loaded: true, configs: [config] });
  const finished = () => {
    const session = useRun.getState().sessions.at(-1)!;
    useRun.setState({ sessions: [{ ...session, status: "finished" }] });
    return session.id;
  };

  it("applies checked profiles to an older saved goal and retains those arguments on rerun", async () => {
    setSaved(saved);
    const checked = goal(["install", "-DskipTests", "-Pprod"]);
    await executeAction("run.runConfig", toolWindowArg(checked));
    expect(ipc.runStart.mock.calls[0]?.[0]).toMatchObject({ args: checked.args, env: saved.env });
    expect(useRun.getState().configs[0]).toBe(saved);

    const sessionId = finished();
    const unchecked = goal(["install", "-DskipTests"]);
    rerunSession(sessionId);
    await vi.waitFor(() => expect(ipc.runStart).toHaveBeenCalledTimes(2));
    expect(ipc.runStart.mock.calls[1]?.[0].args).toEqual(checked.args);

    finished();
    await executeAction("run.runConfig", toolWindowArg(unchecked));
    expect(ipc.runStart.mock.calls[2]?.[0].args).toEqual(unchecked.args);
  });

  it("keeps the saved configuration's own profiles when launched by id", async () => {
    const explicit = { ...saved, args: [...saved.args, "-Ptest"] };
    setSaved(explicit);
    await executeAction("run.runConfig", toolWindowArg(goal([...saved.args, "-Pprod"])));
    expect(ipc.runStart.mock.calls[0]?.[0].args).toEqual([...saved.args, "-Pprod"]);
    finished();
    await executeAction("run.runConfig", explicit.id);
    expect(ipc.runStart.mock.calls[1]?.[0].args).toEqual(explicit.args);
  });

  it("uses explicit typed profiles when a Maven goal reuses a configuration", async () => {
    const explicit = { ...saved, id: "user-defined", args: [...saved.args, "-Pprod"] };
    setSaved(explicit);
    const typed = goal([...saved.args, "--activate-profiles", "test"]);
    await executeAction("run.runConfig", toolWindowArg(typed));
    expect(ipc.runStart.mock.calls[0]?.[0]).toMatchObject({ id: explicit.id, args: typed.args, env: saved.env });
    expect(useRun.getState().configs[0]).toBe(explicit);
  });

  it.each([["-P", "test"], ["-Ptest"], ["--activate-profiles", "test"], ["--activate-profiles=test"]])(
    "matches the same goal irrespective of its saved profile arguments (%s)",
    (...profileArgs) => {
      const named = { ...saved, id: "user-defined", args: [...saved.args, ...profileArgs] };
      setSaved(named);
      const checked = goal([...saved.args, "-Pprod,!dev"]);
      expect(adoptTemporary(checked, false, true)).toMatchObject({ id: named.id, env: saved.env, args: checked.args });
      expect(adoptTemporary(goal(saved.args), false, true).args).toEqual(saved.args);
      expect(useRun.getState().configs).toEqual([named]);
    },
  );

  it("stops a run when its caller's signal is aborted, but not a later run in its tab", async () => {
    const caller = new AbortController();
    const onExit = vi.fn();
    const show = vi.fn();
    provideToolWindowService({ show, isVisible: () => false } as unknown as ToolWindowService);
    await executeAction("run.runConfig", { config: saved, onExit, show: false, signal: caller.signal });
    expect(show).not.toHaveBeenCalled();
    caller.abort();
    await vi.waitFor(() => expect(ipc.runStop).toHaveBeenCalledWith(7));

    ipc.runStop.mockClear();
    const late = new AbortController();
    finished();
    await executeAction("run.runConfig", { config: saved, onExit, show: false, signal: late.signal });
    rerunSession(finished());
    await vi.waitFor(() => expect(onExit).toHaveBeenLastCalledWith(null, true));
    await vi.waitFor(() => expect(ipc.runStart).toHaveBeenCalledTimes(3));
    late.abort();
    await Promise.resolve();
    expect(ipc.runStop).not.toHaveBeenCalled();

    finished();
    await executeAction("run.runConfig", { config: saved, onExit, signal: AbortSignal.abort() });
    await vi.waitFor(() => expect(ipc.runStop).toHaveBeenCalledWith(7));
  });

  it("tells the caller when a running tab is closed or rerun, once", async () => {
    const onExit = vi.fn();
    await executeAction("run.runConfig", { config: saved, onExit, show: false });
    expect(onExit).not.toHaveBeenCalled();
    closeSession(useRun.getState().sessions.at(-1)!.id);
    expect(onExit.mock.calls).toEqual([[null, true]]);

    onExit.mockClear();
    await executeAction("run.runConfig", { config: saved, onExit, show: false });
    // The rerun has the same run id here, and never tells the first caller of its own end.
    rerunSession(finished());
    await vi.waitFor(() => expect(onExit.mock.calls).toEqual([[null, true]]));
  });

  it("keeps the output of runs with the same launch in their own tabs", async () => {
    const run = (id: string, launch?: string) =>
      executeAction("run.runConfig", { config: { ...saved, id, name: id }, onExit: vi.fn(), show: false, launch });
    const finishAll = () =>
      useRun.setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x, status: "finished" as const })) }));
    await run("validate", "build-goals");
    finishAll();
    await run("generate", "build-goals");
    finishAll();
    await run("validate", "build-goals");
    finishAll();
    expect(useRun.getState().sessions.map((s) => s.config.id)).toEqual(["validate", "generate"]);
    await run("other");
    expect(useRun.getState().sessions).toHaveLength(2);
  });
});

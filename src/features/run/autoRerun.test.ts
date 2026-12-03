import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";

const ipc = vi.hoisted(() => ({
  runStart: vi.fn(async (_config: RunConfig) => ({ status: "ok", data: { id: 7, pty: false } })),
  runStop: vi.fn(async () => ({ status: "ok", data: null })),
}));
const syntax = vi.hoisted(() => ({ errors: vi.fn(async (_doc: number) => ({ errors: [] as unknown[] })) }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const syntaxErrors = async (doc: number) => ({ status: "ok", data: await syntax.errors(doc) });
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc, syntaxErrors } };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));

import { _emitEditorEvent } from "@/editor/api";
import { useProject } from "@/platform/project";
import {
  provideEditorService,
  provideNotificationService,
  provideToolWindowService,
  useDebugRunSessions,
  type EditorService,
  type ToolWindowService,
} from "@/workbench/contributions";
import { autoTestDelay, setAutoTestDelay, toggleAutoRerun, watchSavesForAutoRerun } from "./autoRerun";
import { closeSession, setBeforeLaunchRunner, resetRuns, startRun, stopSession, useRun } from "./store";

const config = (id = "pytest:a"): RunConfig =>
  ({
    id,
    name: id,
    kind: "pytest",
    command: "pytest",
    args: [],
    cwd: null,
    env: {},
    isTest: true,
  }) as unknown as RunConfig;

const save = (path = "/p/test_a.py", doc = 1) => _emitEditorEvent({ type: "docSaved", doc, path });
const wait = (ms = 3000) => vi.advanceTimersByTimeAsync(ms);
const runs = () => ipc.runStart.mock.calls.length;
const finish = () =>
  useRun.setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x, status: "finished" as const })) }));

let off: () => void;
let id: string;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  syntax.errors.mockResolvedValue({ errors: [] });
  useProject.setState({ settings: null, project: { root: "/p" } as never });
  provideNotificationService({ notify: vi.fn() });
  provideToolWindowService({ show: vi.fn(), hide: vi.fn() } as unknown as ToolWindowService);
  off = watchSavesForAutoRerun();
  id = (await startRun(config(), undefined, undefined, { prepared: true }))!.id;
  finish();
  toggleAutoRerun(id);
  await wait(10);
});
afterEach(() => {
  off();
  resetRuns(false);
  setAutoTestDelay(3);
  vi.useRealTimers();
});

describe("Rerun Automatically", () => {
  it("runs once, the delay after the last of several saves, in the same tab", async () => {
    save();
    await wait(2000);
    save("/p/a.py", 2);
    await wait(2999);
    expect(runs()).toBe(1);
    await wait(1);
    expect(runs()).toBe(2);
    expect(useRun.getState().sessions).toHaveLength(1);
    expect(useRun.getState().sessions[0]!.autoRerun).toBe(true);
    await wait(20_000);
    expect(runs()).toBe(2);
  });

  it("uses the chosen delay", async () => {
    setAutoTestDelay(1);
    expect(autoTestDelay()).toBe(1);
    save();
    await wait(1000);
    expect(runs()).toBe(2);
  });

  it("ignores saves outside the project and of the IDE's own files, and does nothing when off", async () => {
    save("/other/x.py");
    save("/p/.openidea/run.toml");
    await wait();
    toggleAutoRerun(id);
    save();
    await wait();
    expect(runs()).toBe(1);
  });

  it("waits while a saved file has a syntax error", async () => {
    syntax.errors.mockImplementation(async (doc) => ({
      errors: doc === 1 && syntax.errors.mock.calls.length < 3 ? [{}] : [],
    }));
    save();
    await wait();
    expect(runs()).toBe(1);
    // Saving another file does not run while the first one is still broken.
    save("/p/b.py", 2);
    await wait();
    expect(runs()).toBe(1);
    save();
    await wait();
    expect(runs()).toBe(2);
  });

  it("runs when the file's language has no parser", async () => {
    syntax.errors.mockRejectedValue(new Error("unavailable"));
    save("/p/data.txt");
    await wait();
    expect(runs()).toBe(2);
  });

  it("lets a running test end, then runs it again once", async () => {
    useRun.setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x, status: "running" as const, runId: 7 })) }));
    save();
    await wait();
    save();
    await wait();
    expect(runs()).toBe(1);
    expect(ipc.runStop).not.toHaveBeenCalled();
    finish();
    await wait(10);
    expect(runs()).toBe(2);
  });

  it("runs a pending rerun after the user stops the run, as IDEA", async () => {
    useRun.setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x, status: "running" as const, runId: 7 })) }));
    save();
    await wait();
    await stopSession(id);
    finish();
    await wait(10);
    expect(runs()).toBe(2);
  });

  it("keeps the old results when the build before launch fails, and tries again on the next save", async () => {
    const build = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    setBeforeLaunchRunner(build);
    useRun.setState((s) => ({
      sessions: s.sessions.map((x) => ({ ...x, config: { ...x.config, beforeLaunch: [{}] } as RunConfig })),
    }));
    save();
    await wait();
    await wait(20_000);
    expect(build).toHaveBeenCalledTimes(1);
    expect(runs()).toBe(1);
    save();
    await wait();
    expect(runs()).toBe(2);
  });

  /** A before launch build that ends when the returned function is called. */
  function slowBuild() {
    const ends: Array<(ok: boolean) => void> = [];
    const build = vi.fn(() => new Promise<boolean>((r) => ends.push(r)));
    setBeforeLaunchRunner(build);
    useRun.setState((s) => ({
      sessions: s.sessions.map((x) => ({ ...x, config: { ...x.config, beforeLaunch: [{}] } as RunConfig })),
    }));
    return { build, end: () => ends.splice(0).forEach((r) => r(true)) };
  }

  it("builds once at a time when saving again before the launch", async () => {
    const { build, end } = slowBuild();
    save();
    await wait();
    save();
    await wait();
    expect(build).toHaveBeenCalledTimes(1);
    end();
    await wait(10);
    // The save made during the build gets its own run, after this one ends.
    expect(runs()).toBe(2);
    expect(ipc.runStop).not.toHaveBeenCalled();
  });

  it.each([
    ["the tab is closed", () => closeSession(id)],
    ["the toggle is turned off", () => toggleAutoRerun(id)],
    ["the project changes", () => (resetRuns(false), useProject.setState({ project: { root: "/q" } as never }))],
  ])("launches nothing when %s during the build", async (_name, act) => {
    const { end } = slowBuild();
    save();
    await wait();
    act();
    end();
    await wait(10);
    expect(runs()).toBe(1);
  });

  it("waits for a debug session of the configuration, without asking or stopping it", async () => {
    const stop = vi.fn();
    const debug = { config: { id: "pytest:a" }, status: "running", stop };
    useDebugRunSessions.setState({ serviceSessions: [debug] as never });
    save();
    await wait();
    expect(runs()).toBe(1);
    expect(stop).not.toHaveBeenCalled();
    useDebugRunSessions.setState({ serviceSessions: [] });
    await wait(10);
    expect(runs()).toBe(2);
  });

  it("keeps a save made while the run is starting", async () => {
    useRun.setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x, status: "starting" as const, runId: null })) }));
    save();
    await wait();
    expect(runs()).toBe(1);
    finish();
    await wait(10);
    expect(runs()).toBe(2);
  });

  it("saves nothing itself", async () => {
    const saveAll = vi.fn(async () => {});
    provideEditorService({ saveAll } as unknown as EditorService);
    save();
    await wait();
    expect(runs()).toBe(2);
    expect(saveAll).not.toHaveBeenCalled();
  });

  it("runs two tabs of a configuration that doesn't allow parallel runs one after the other", async () => {
    useRun.setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x, pinned: true })) }));
    const second = (await startRun(config(), undefined, undefined, { prepared: true }))!.id;
    finish();
    toggleAutoRerun(second);
    ipc.runStart.mockClear();
    await wait(10);
    save();
    await wait();
    expect(runs()).toBe(1);
    finish();
    await wait(10);
    expect(runs()).toBe(2);
    expect(ipc.runStop).not.toHaveBeenCalled();
  });

  it("does not rerun a running test turned off meanwhile", async () => {
    useRun.setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x, status: "running" as const, runId: 7 })) }));
    save();
    await wait();
    toggleAutoRerun(id);
    finish();
    await wait();
    expect(runs()).toBe(1);
  });

  it("leaves out a run started after the save", async () => {
    save();
    await wait(1000);
    await startRun(config(), id, undefined, { prepared: true });
    finish();
    await wait();
    expect(runs()).toBe(2);
  });

  it("forgets a closed tab and another project's pending saves", async () => {
    save();
    closeSession(id);
    await wait();
    expect(runs()).toBe(1);

    id = (await startRun(config(), undefined, undefined, { prepared: true }))!.id;
    finish();
    toggleAutoRerun(id);
    await wait(10);
    save();
    useProject.setState({ project: { root: "/q" } as never });
    await wait();
    expect(runs()).toBe(2);
  });

  it("reruns every tab with the toggle on, keeping the active one", async () => {
    const pin = () => useRun.setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x, pinned: true })) }));
    pin();
    const other = (await startRun(config("pytest:b"), undefined, undefined, { prepared: true }))!.id;
    finish();
    pin();
    const third = (await startRun(config("pytest:c"), undefined, undefined, { prepared: true }))!.id;
    finish();
    toggleAutoRerun(other);
    ipc.runStart.mockClear();
    await wait(10);
    save();
    await wait();
    expect(ipc.runStart.mock.calls.map(([c]) => c.id).sort()).toEqual(["pytest:a", "pytest:b"]);
    expect(useRun.getState().activeSession).toBe(third);
  });

  it("drops the toggle when another configuration takes the tab", async () => {
    await startRun(config("pytest:b"), id, undefined, { prepared: true });
    expect(useRun.getState().sessions[0]!.autoRerun).toBeFalsy();
  });
});

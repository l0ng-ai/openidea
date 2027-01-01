import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IdeError, Profile, RunConfig } from "@/platform/ipc";

const ipc = vi.hoisted(() => ({
  prepare: vi.fn(),
  collect: vi.fn(),
  gc: vi.fn(),
  jfrDump: vi.fn(),
  notify: vi.fn(),
  action: vi.fn(),
}));

vi.mock("@/platform/actions", () => ({ executeAction: ipc.action }));

vi.mock("@/platform/ipc", async (real) => ({
  IpcError: (await real<typeof import("@/platform/ipc")>()).IpcError,
  call: async <T>(p: Promise<{ status: "ok"; data: T } | { status: "error"; error: IdeError }>) => {
    const r = await p;
    if (r.status === "error") throw new (await import("@/platform/ipc")).IpcError(r.error);
    return r.data;
  },
  commands: {
    profilerPrepare: ipc.prepare,
    profilerCollect: ipc.collect,
    profilerGcBeforeStop: ipc.gc,
    profilerJfrDumpBeforeStop: ipc.jfrDump,
  },
  isTauri: () => true,
}));

vi.mock("@/workbench/contributions", () => ({
  notifications: () => ({ notify: ipc.notify }),
  toolWindowService: () => ({ show: vi.fn() }),
}));

import { LIVE_NOT_COLLECTED, LIVE_NOT_STOPPED, profilerExecutor } from "./executor";
import { resetProfiler, useProfiler } from "./store";

const config: RunConfig = {
  id: "c",
  name: "App",
  kind: "application",
  command: "java",
  args: ["-cp", "x", "A"],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
};

const profile = { profiler: "async-profiler", unit: "bytes", mode: "liveObjects", calls: [] } as unknown as Profile;
const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });

beforeEach(() => {
  resetProfiler();
  ipc.prepare.mockReset();
  ipc.collect.mockReset();
  ipc.gc.mockReset();
  ipc.jfrDump.mockReset();
  ipc.notify.mockReset();
  ipc.action.mockReset();
  ipc.prepare.mockImplementation(() => ok({ status: "ready", launch: config, spec: { id: "s" } }));
  ipc.collect.mockImplementation(() => ok(profile));
});

async function snapshotOf(mode: "cpu" | "allocations" | "liveObjects", collected: number | null, stopped: boolean) {
  const launch = await profilerExecutor(mode).prepare(config);
  if (collected !== null) {
    ipc.gc.mockImplementation(() => ok(collected));
    await launch!.beforeStop!(1 as never);
  }
  const before = useProfiler.getState().snapshots.length;
  launch!.finished({ exitCode: 0, stopped });
  await vi.waitFor(() => expect(useProfiler.getState().snapshots).toHaveLength(before + 1));
  return useProfiler.getState().snapshots[0]!;
}

describe("profiler executors", () => {
  it("says that a cProfile run's call tree is estimated", async () => {
    const edge = { caller: 1, callee: 2, selfWeight: 1, total: 2, calls: 3, primitiveCalls: 3 };
    ipc.collect.mockImplementation(() => ok({ ...profile, profiler: "cProfile", mode: "cpu", calls: [edge] }));
    expect((await snapshotOf("cpu", null, false)).notice).toMatch(/^cProfile records callers and callees/);
    ipc.collect.mockImplementation(() => ok({ ...profile, mode: "cpu" }));
    expect((await snapshotOf("cpu", null, true)).notice).toBeNull();
  });

  it("describes the three modes", () => {
    expect(
      (["cpu", "allocations", "liveObjects"] as const).map((m) => {
        const e = profilerExecutor(m);
        return [e.id, e.label("App"), e.action, e.order];
      }),
    ).toEqual([
      ["profiler", "Profile 'App'", "run.profile", 20],
      ["profilerAllocations", "Profile 'App' Allocations", "run.profileAllocations", 21],
      ["profilerLiveObjects", "Profile 'App' Live Objects", "run.profileLiveObjects", 22],
    ]);
  });

  it("answers a profiler that cannot run even when Run notifications are turned off", async () => {
    ipc.prepare.mockImplementationOnce(() =>
      ok({
        status: "missingTool",
        tool: "async-profiler",
        message: "Profiling JVM applications needs async-profiler.",
        install: null,
        homepage: "https://example.com",
      }),
    );
    expect(await profilerExecutor("cpu").prepare(config)).toBeNull();
    ipc.prepare.mockImplementationOnce(() => ok({ status: "unsupported", reason: "Not a JVM program" }));
    expect(await profilerExecutor("cpu").prepare(config)).toBeNull();
    expect(ipc.notify.mock.calls.map(([n]) => [n.title, n.userInitiated])).toEqual([
      ["async-profiler is not installed", true],
      ["Cannot profile 'App'", true],
    ]);
  });

  it("offers to install a missing registry tool instead of running", async () => {
    const error = {
      kind: "notFound",
      message: "dotnet-trace is not installed",
      data: { type: "tool", tool: "dotnet-trace", missing: true },
    };
    ipc.prepare.mockImplementationOnce(() => Promise.resolve({ status: "error", error }));
    expect(await profilerExecutor("cpu").prepare({ ...config, kind: "dotnet", command: "dotnet" })).toBeNull();
    expect(ipc.action).toHaveBeenCalledWith("tools.promptInstall", { name: "dotnet-trace", refactoring: "Profile" });
    ipc.prepare.mockImplementationOnce(() => Promise.resolve({ status: "error", error: { ...error, data: null } }));
    await expect(profilerExecutor("cpu").prepare(config)).rejects.toThrow("dotnet-trace is not installed");
  });

  it("prepare sends the executor's mode", async () => {
    for (const mode of ["cpu", "allocations", "liveObjects"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- each iteration asserts the last prepare call for its mode before the next mode runs.
      await profilerExecutor(mode).prepare(config);
      expect(ipc.prepare).toHaveBeenLastCalledWith(config, mode);
    }
  });

  it("a JFR run asks the JVM to write its recording before Stop, and a failure lets the Stop go on", async () => {
    const spec = { kind: "jfr", file: "/p/recording.jfr", root: "/p", mode: "cpu" };
    ipc.prepare.mockImplementation(() => ok({ status: "ready", launch: config, spec }));
    const launch = await profilerExecutor("cpu").prepare(config);
    ipc.jfrDump.mockImplementationOnce(() => ok(true));
    await launch!.beforeStop!(7 as never);
    expect(ipc.jfrDump).toHaveBeenCalledWith(7, spec);
    ipc.jfrDump.mockImplementationOnce(() => Promise.resolve({ status: "error", error: "boom" }));
    await expect(launch!.beforeStop!(7 as never)).resolves.toBeUndefined();
  });

  it("only live objects and JFR runs have beforeStop", async () => {
    const has = async (mode: "cpu" | "allocations" | "liveObjects") =>
      typeof (await profilerExecutor(mode).prepare(config))!.beforeStop;
    // A spec of another profiler (async-profiler, py-spy): nothing to do before Stop.
    expect(await has("cpu")).toBe("undefined");
    expect(await has("allocations")).toBe("undefined");
    expect(await has("liveObjects")).toBe("function");
  });

  it("live snapshot of a run that ended by itself carries the notice", async () => {
    const s = await snapshotOf("liveObjects", null, false);
    expect(s.notice).toBe(LIVE_NOT_STOPPED);
    expect(ipc.gc).not.toHaveBeenCalled();
  });

  it("live snapshot without a collected JVM carries the notice", async () => {
    const s = await snapshotOf("liveObjects", 0, true);
    expect(s.notice).toBe(LIVE_NOT_COLLECTED);
  });

  it("a failed GC request counts as no collection", async () => {
    const launch = await profilerExecutor("liveObjects").prepare(config);
    ipc.gc.mockImplementation(() => Promise.resolve({ status: "error", error: "boom" }));
    await launch!.beforeStop!(1 as never);
    launch!.finished({ exitCode: 0, stopped: true });
    await vi.waitFor(() => expect(useProfiler.getState().snapshots).toHaveLength(1));
    expect(useProfiler.getState().snapshots[0]?.notice).toBe(LIVE_NOT_COLLECTED);
  });

  it("live snapshot after GC has no notice", async () => {
    const s = await snapshotOf("liveObjects", 1, true);
    expect(s.notice).toBeNull();
    expect(ipc.gc).toHaveBeenCalledWith(1);
  });

  it("beforeStop works detached from the launch object", async () => {
    const launch = await profilerExecutor("liveObjects").prepare(config);
    const { beforeStop, finished } = launch!;
    ipc.gc.mockImplementation(() => ok(2));
    await beforeStop!(1 as never);
    finished({ exitCode: 0, stopped: true });
    await vi.waitFor(() => expect(useProfiler.getState().snapshots).toHaveLength(1));
    expect(useProfiler.getState().snapshots[0]?.notice).toBeNull();
  });

  it("each launch remembers its own collection", async () => {
    const first = await profilerExecutor("liveObjects").prepare(config);
    ipc.gc.mockImplementation(() => ok(1));
    await first!.beforeStop!(1 as never);
    const second = await profilerExecutor("liveObjects").prepare(config);
    second!.finished({ exitCode: 0, stopped: true });
    await vi.waitFor(() => expect(useProfiler.getState().snapshots).toHaveLength(1));
    expect(useProfiler.getState().snapshots[0]?.notice).toBe(LIVE_NOT_COLLECTED);
  });

  it("allocation snapshot has no notice", async () => {
    const s = await snapshotOf("allocations", null, true);
    expect(s.notice).toBeNull();
    const cpu = await snapshotOf("cpu", null, false);
    expect(cpu.notice).toBeNull();
  });
});

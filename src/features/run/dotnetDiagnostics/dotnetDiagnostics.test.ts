import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { commands, type DotnetCounters, type GcHeap, type IdeError, type RunConfig } from "@/platform/ipc";
import { closeStackTrace, useStackTraces } from "../stackTrace";
import { useRun, type RunSession, type SessionStatus } from "../store";
import { activateDotnetDiagnostics, stopCounters } from "./actions";
import { counterRows, formatBytes } from "./DotnetDiagnosticsPanels";
import { filterTypes, type DotnetCountersTab, type GcHeapTab } from "./store";

const channels = vi.hoisted(() => [] as Array<{ onmessage: (v: unknown) => void }>);
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: (v: unknown) => void = () => {};
    constructor() {
      channels.push(this);
    }
  },
}));

const promptInstall = vi.hoisted(() => vi.fn());
const showToolWindow = vi.hoisted(() => vi.fn());
vi.mock("@/workbench/contributions", async (orig) => ({
  ...(await orig<typeof import("@/workbench/contributions")>()),
  toolWindowService: () => ({ show: showToolWindow }),
}));

function config(kind: string, patch: Partial<RunConfig> = {}): RunConfig {
  return {
    id: `${kind}:Shop`,
    name: "Shop",
    kind,
    command: "dotnet",
    args: [],
    cwd: null,
    env: {},
    detected: true,
    isTest: false,
    debugAdapter: null,
    ...patch,
  };
}

function start(c: RunConfig, status: SessionStatus = "running") {
  const session: RunSession = {
    id: "s1",
    config: c,
    runId: 7,
    status,
    exitCode: null,
    startedAt: 0,
    endedAt: null,
    stdinClosed: false,
  };
  useRun.setState({ sessions: [session], activeSession: session.id });
}

const ok = <T>(data: T) => ({ status: "ok" as const, data });
const err = (error: IdeError) => ({ status: "error" as const, error });
const CANCELLED: IdeError = { kind: "cancelled", message: "cancelled", data: null };

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const tabs = () => useStackTraces.getState().tabs;
const countersTab = () => tabs()[0] as DotnetCountersTab;
const heapTab = () => tabs()[0] as GcHeapTab;
const flush = () => new Promise((r) => setTimeout(r, 0));

const values: DotnetCounters = {
  pid: 4242,
  cpu: 12.5,
  workingSetMb: 48,
  gcHeapMb: 3.2,
  gen0Gcs: 2,
  gen1Gcs: 0,
  gen2Gcs: 0,
  threadPoolQueue: 0,
  threadPoolThreads: 3,
  exceptions: 20,
};

const heap: GcHeap = {
  pid: 4242,
  file: "/cache/gcdumps/1/dotnet-4242.gcdump",
  bytes: 4_000_000,
  objects: 90_000,
  types: [
    { name: "Shop.Order", module: "Shop.dll", count: 75_000, size: 32, total: 2_400_000 },
    { name: "System.String", module: "System.Private.CoreLib.dll", count: 75_000, size: 20, total: 1_500_000 },
  ],
};

let dispose: () => void;
let disposeTools: () => void;
beforeEach(async () => {
  const { registerActions } = await import("@/platform/actions");
  disposeTools = registerActions([
    {
      id: "tools.promptInstall",
      title: "Install",
      category: "Tools",
      hidden: true,
      run: ({ arg }) => promptInstall(arg),
    },
  ]);
  dispose = activateDotnetDiagnostics();
  useStackTraces.setState({ tabs: [], dialog: null });
  channels.length = 0;
  promptInstall.mockClear();
});
afterEach(() => {
  dispose();
  disposeTools();
  vi.restoreAllMocks();
  useRun.setState({ sessions: [], activeSession: null });
});

describe(".NET diagnostics actions", () => {
  it("are enabled only for a running .NET project", () => {
    const enabled = () => ["run.dotnetCounters", "run.dotnetHeapSnapshot"].map((id) => isActionEnabled(getAction(id)!));
    start(config("dotnet"));
    expect(enabled()).toEqual([true, true]);
    start(config("dotnet"), "finished");
    expect(enabled()).toEqual([false, false]);
    start(config("dotnet-test", { isTest: true }));
    expect(enabled()).toEqual([false, false]);
    start(config("application"));
    expect(enabled()).toEqual([false, false]);
  });

  it("streams counters into a tab until the program exits", async () => {
    start(config("dotnet"));
    const done = deferred<ReturnType<typeof ok<null>>>();
    const spy = vi.spyOn(commands, "dotnetCounters").mockReturnValue(done.promise);
    await executeAction("run.dotnetCounters");
    expect(spy).toHaveBeenCalledWith(expect.any(Number), { kind: "run", run: 7 }, channels[0]);
    expect(countersTab()).toMatchObject({ title: "Counters: Shop", status: "connecting", values: null });
    expect(useRun.getState().activeSession).toBe(countersTab().id);
    channels[0]!.onmessage(values);
    expect(countersTab()).toMatchObject({ status: "running", values });
    done.resolve(ok(null));
    await flush();
    expect(countersTab()).toMatchObject({ status: "exited", values });
  });

  it("stops the tool on Stop and when the tab closes", async () => {
    start(config("dotnet"));
    const cancel = vi.spyOn(commands, "cancelRequest").mockResolvedValue(undefined as never);
    const first = deferred<ReturnType<typeof err>>();
    vi.spyOn(commands, "dotnetCounters").mockReturnValueOnce(first.promise);
    await executeAction("run.dotnetCounters");
    const request = vi.mocked(commands.dotnetCounters).mock.calls[0]![0];
    stopCounters(countersTab().id);
    expect(cancel).toHaveBeenCalledWith(request);
    first.resolve(err(CANCELLED));
    await flush();
    expect(countersTab().status).toBe("stopped");

    cancel.mockClear();
    const second = deferred<ReturnType<typeof err>>();
    vi.mocked(commands.dotnetCounters).mockReturnValueOnce(second.promise);
    // The Run session's toolbar again: its tab is the active one.
    useRun.setState({ activeSession: "s1" });
    await executeAction("run.dotnetCounters", "s1");
    const other = vi.mocked(commands.dotnetCounters).mock.calls[1]![0];
    closeStackTrace(tabs()[1]!.id);
    expect(cancel).toHaveBeenCalledWith(other);
    second.resolve(err(CANCELLED));
  });

  it("offers to install a missing tool and closes the tab", async () => {
    start(config("dotnet"));
    const missing: IdeError = {
      kind: "notFound",
      message: "dotnet-counters is not installed",
      data: { type: "tool", tool: "dotnet-counters", missing: true },
    };
    vi.spyOn(commands, "dotnetCounters").mockResolvedValue(err(missing));
    await executeAction("run.dotnetCounters");
    await flush();
    expect(tabs()).toEqual([]);
    expect(promptInstall).toHaveBeenCalledWith({ name: "dotnet-counters", refactoring: ".NET Counters" });
  });

  it("shows why the counters failed: an exited or non-.NET process", async () => {
    start(config("dotnet"));
    const notDotnet: IdeError = {
      kind: "invalidInput",
      message: "No .NET process with diagnostics enabled runs in this session.",
      data: null,
    };
    vi.spyOn(commands, "dotnetCounters").mockResolvedValue(err(notDotnet));
    await executeAction("run.dotnetCounters");
    await flush();
    expect(countersTab()).toMatchObject({ status: "failed", error: notDotnet.message });
  });

  it("captures a heap snapshot into a tab, and again on request", async () => {
    start(config("dotnet"));
    const spy = vi.spyOn(commands, "dotnetGcdump").mockResolvedValue(ok(heap));
    await executeAction("run.dotnetHeapSnapshot");
    expect(heapTab()).toMatchObject({ title: "Heap: Shop", capturing: false, heap, error: null });
    const failed: IdeError = { kind: "invalidInput", message: "The process has exited.", data: null };
    spy.mockResolvedValueOnce(err(failed));
    const { captureHeap } = await import("./actions");
    await captureHeap(heapTab());
    // The last snapshot stays: only the new capture failed.
    expect(heapTab()).toMatchObject({ capturing: false, heap, error: "The process has exited." });
  });

  it("takes a debug session's target from the debugger", async () => {
    const spy = vi.spyOn(commands, "dotnetGcdump").mockResolvedValue(ok(heap));
    await executeAction("run.openDotnetHeapSnapshot", { target: { kind: "debug", session: 3 }, name: "Shop (debug)" });
    expect(spy).toHaveBeenCalledWith(expect.any(Number), { kind: "debug", session: 3 });
    expect(heapTab().title).toBe("Heap: Shop (debug)");
    // The Debug tool window may be in front: the tab must be seen.
    expect(showToolWindow).toHaveBeenCalledWith("run", true);
    // Without a request there is nothing to watch.
    await executeAction("run.openDotnetCounters", "s1");
    expect(tabs()).toHaveLength(1);
  });
});

describe(".NET heap snapshot view", () => {
  it("filters types by name or assembly", () => {
    expect(filterTypes(heap, "").length).toBe(2);
    expect(filterTypes(heap, "order").map((t) => t.name)).toEqual(["Shop.Order"]);
    expect(filterTypes(heap, "CORELIB").map((t) => t.name)).toEqual(["System.String"]);
  });

  it("shows the counters' MB as dotnet-counters does (1 MB = 1,000,000 bytes)", () => {
    const rows = Object.fromEntries(counterRows(values));
    expect(rows["Working set"]).toBe("48.0 MB");
    expect(rows["GC heap size"]).toBe("3.2 MB");
  });

  it("formats sizes in 1024-based units", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2_400_000)).toBe("2.3 MB");
    expect(formatBytes(5 * 1024 ** 3)).toBe("5.0 GB");
  });
});

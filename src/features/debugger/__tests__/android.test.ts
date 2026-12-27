import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AndroidModule, LaunchConfig } from "@/platform/ipc";
import { provideNotificationService } from "@/workbench/contributions";
import { androidLaunchConfig, debugAndroidApp, type AndroidDebugRequest } from "../android";
import { useDebug } from "../state";

const ipc = vi.hoisted(() => ({
  androidDebugStart: vi.fn(),
  androidDebugStop: vi.fn(),
  cancelRequest: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
const java = vi.hoisted(() => ({ ready: vi.fn(async (..._args: unknown[]) => true) }));
vi.mock("../java", async (original) => ({
  ...(await original<typeof import("../java")>()),
  jvmAttachDebuggerReady: java.ready,
}));
const prepared = vi.hoisted(() => ({ startPreparedSession: vi.fn() }));
vi.mock("../state", async (original) => ({ ...(await original<typeof import("../state")>()), ...prepared }));

const ok = <T>(data: T) => ({ status: "ok", data });
const err = (message: string) => ({ status: "error", error: { kind: "invalidInput", message, data: null } });

const module = { path: ":app", dir: "/p/app" } as AndroidModule;
const request: AndroidDebugRequest = {
  serial: "R5GL72BXTLY",
  applicationId: "com.example.notes.free.debug",
  activity: "com.example.notes.MainActivity",
  module,
  sourceRoots: ["/p/app/src/main/kotlin", "/p/app/src/free/kotlin", "/p/core/src/main/kotlin"],
};
const target = { pid: 4242, port: 38211, launched: true };

/** startPreparedSession running `prepare`, then what `after` does with its launch config. */
function preparesThen(after: (launch: LaunchConfig, signal: AbortSignal) => Promise<number | null>, abort = false) {
  prepared.startPreparedSession.mockImplementation(async (_config, prepare) => {
    const controller = new AbortController();
    if (abort) ipc.androidDebugStart.mockImplementation(async () => (controller.abort(), ok(target)));
    try {
      return await after(await prepare(controller.signal, vi.fn()), controller.signal);
    } catch (e) {
      if (controller.signal.aborted) return null;
      throw e;
    }
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  useDebug.setState({ sessions: {}, active: null, console: {} });
  provideNotificationService({ notify: vi.fn() });
  ipc.androidDebugStart.mockResolvedValue(ok(target));
  ipc.androidDebugStop.mockResolvedValue(ok(null));
  ipc.cancelRequest.mockResolvedValue(ok(null));
});

describe("androidLaunchConfig", () => {
  it("attaches the Kotlin adapter to the forwarded port with the variant's source folders", () => {
    const launch = androidLaunchConfig("app", request, 38211);
    expect(launch).toMatchObject({ adapter: "kotlin-debug-adapter", request: "attach", cwd: "/p/app" });
    expect(JSON.parse(launch.extraJson!)).toEqual({
      projectRoot: "/p/app",
      sourceRoots: request.sourceRoots,
      hostName: "127.0.0.1",
      port: 38211,
      timeout: 30_000,
    });
  });
});

describe("debugAndroidApp", () => {
  it("removes the forward and stops the app once the session ends", async () => {
    preparesThen(async () => {
      useDebug.setState({ sessions: { 5: { id: 5, status: "running" } as never } });
      return 5;
    });
    await debugAndroidApp(request);
    expect(ipc.androidDebugStart).toHaveBeenCalledWith(
      expect.any(Number),
      "R5GL72BXTLY",
      "com.example.notes.free.debug",
      "com.example.notes.MainActivity",
      null,
      false,
      "local",
    );
    expect(ipc.androidDebugStop).not.toHaveBeenCalled();
    useDebug.setState({ sessions: { 5: { id: 5, status: "terminated" } as never } });
    useDebug.setState({ sessions: {} });
    expect(ipc.androidDebugStop).toHaveBeenCalledTimes(1);
    expect(ipc.androidDebugStop).toHaveBeenCalledWith("R5GL72BXTLY", "com.example.notes.free.debug", 38211, "local");
  });

  it("asks the backend to force-stop an app a run started for debugging", async () => {
    preparesThen(async () => null);
    await debugAndroidApp({ ...request, activity: null, stopApp: true });
    expect(ipc.androidDebugStart.mock.calls[0]!.slice(3)).toEqual([null, null, true, "local"]);
    expect(ipc.androidDebugStop).toHaveBeenCalledWith("R5GL72BXTLY", "com.example.notes.free.debug", 38211, "local");
  });

  it("repeats the whole request, or what the run asks for, once a missing debugger is installed", async () => {
    preparesThen(async () => null);
    await debugAndroidApp(request, undefined, { show: false });
    const options = prepared.startPreparedSession.mock.calls[0]![2];
    expect(options.show).toBe(false);
    options.retry();
    // A new forward: the first one was removed with the failed session.
    await vi.waitFor(() => expect(ipc.androidDebugStart).toHaveBeenCalledTimes(2));

    const retry = vi.fn();
    await debugAndroidApp(request, undefined, { retry });
    prepared.startPreparedSession.mock.calls.at(-1)![2].retry();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("attaches to nothing without a debugger, except to an app a run started after checking", async () => {
    java.ready.mockResolvedValue(false);
    try {
      preparesThen(async () => null);
      await debugAndroidApp({ ...request, activity: null });
      expect(java.ready.mock.calls[0]![3]).toContain("Android");
      expect(ipc.androidDebugStart).not.toHaveBeenCalled();
      await debugAndroidApp({ ...request, activity: null, stopApp: true });
      expect(ipc.androidDebugStart).toHaveBeenCalledTimes(1);
    } finally {
      java.ready.mockResolvedValue(true);
    }
  });

  it("cleans up when the adapter fails to attach", async () => {
    preparesThen(async () => {
      throw new Error("attach failed");
    });
    await expect(debugAndroidApp(request)).rejects.toThrow("attach failed");
    expect(ipc.androidDebugStop).toHaveBeenCalledTimes(1);
  });

  it("cleans up when Stop comes as the app shows up", async () => {
    preparesThen(async () => 5, true);
    await debugAndroidApp(request);
    expect(ipc.androidDebugStop).toHaveBeenCalledTimes(1);
  });

  it("has nothing to clean up when the backend refuses", async () => {
    ipc.androidDebugStart.mockResolvedValue(err("com.example.notes is not debuggable"));
    preparesThen(async () => 5);
    await expect(debugAndroidApp(request)).rejects.toThrow("not debuggable");
    expect(ipc.androidDebugStop).not.toHaveBeenCalled();
  });

  it("cancels the backend wait on Stop", async () => {
    let signal: AbortSignal | null = null;
    ipc.androidDebugStart.mockImplementation(
      () =>
        new Promise((resolve) => {
          signal!.addEventListener("abort", () => resolve(err("cancelled")));
        }),
    );
    prepared.startPreparedSession.mockImplementation(async (_config, prepare) => {
      const controller = new AbortController();
      signal = controller.signal;
      const pending = prepare(controller.signal, vi.fn()).catch(() => null);
      controller.abort();
      await pending;
      return null;
    });
    await debugAndroidApp({ ...request, activity: null, pid: 4242 });
    expect(ipc.cancelRequest).toHaveBeenCalledTimes(1);
    expect(ipc.androidDebugStart.mock.calls[0]!.slice(3)).toEqual([null, 4242, false, "local"]);
    expect(ipc.androidDebugStop).not.toHaveBeenCalled();
  });
});

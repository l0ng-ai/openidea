import { afterEach, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";

const ipc = vi.hoisted(() => ({
  runStart: vi.fn(async (_config: RunConfig) => ({ status: "ok", data: { id: 1, pty: false } })),
  runStop: vi.fn(async () => ({ status: "ok", data: null })),
  cancelRequest: vi.fn(async () => ({ status: "ok", data: null })),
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

import { provideToolWindowService, type ToolWindowService } from "@/workbench/contributions";
import { BUILTIN, selectDevice, setBuiltinProvider, type BuiltinDeviceProvider } from "./devices";
import { resetRuns, startRun, stopSession, useRun } from "./store";

const install: RunConfig = {
  id: "gradle:installDebug",
  name: "installDebug",
  kind: "shell",
  command: "./gradlew",
  args: [":app:installDebug"],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
};

afterEach(() => {
  resetRuns();
  setBuiltinProvider("android-devices", null);
});

it.each([
  ["a run", { prepared: true }],
  ["an Android Debug", { launch: { ...install, name: "waiting for the debugger" }, prepareDevice: true }],
])("Stop of %s while the chosen emulator boots gives up the wait and starts nothing", async (_name, options) => {
  provideToolWindowService({ show: vi.fn(), hide: vi.fn(), isVisible: () => true } as unknown as ToolWindowService);
  let seen: AbortSignal | undefined;
  const provider: BuiltinDeviceProvider = {
    pluginId: BUILTIN,
    id: "android-devices",
    name: "Android",
    appliesTo: "installDebug",
    runArgs: [],
    env: { ANDROID_SERIAL: "${device.id}" },
    list: async () => [],
    // Boots until the run is stopped.
    prepare: (_id, signal) =>
      new Promise((_resolve, reject) => {
        seen = signal;
        signal?.addEventListener("abort", () => reject(signal.reason));
      }),
  };
  setBuiltinProvider(provider.id, provider);
  selectDevice(provider, { id: "avd:Pixel_9", name: "Pixel 9" });

  const run = startRun(install, undefined, undefined, options);
  await vi.waitFor(() => expect(seen).toBeDefined());
  const session = useRun.getState().sessions.at(-1)!;
  await stopSession(session.id);
  await run;

  expect(seen!.aborted).toBe(true);
  expect(ipc.runStart).not.toHaveBeenCalled();
});

it("a stopped wait that ends after a rerun leaves the rerun alone", async () => {
  provideToolWindowService({ show: vi.fn(), hide: vi.fn(), isVisible: () => true } as unknown as ToolWindowService);
  let endOldWait: (e: unknown) => void = () => {};
  let calls = 0;
  const provider: BuiltinDeviceProvider = {
    pluginId: BUILTIN,
    id: "android-devices",
    name: "Android",
    appliesTo: "installDebug",
    runArgs: [],
    env: { ANDROID_SERIAL: "${device.id}" },
    list: async () => [],
    // The first wait ends only later (between polls); the rerun finds the emulator online.
    prepare: () =>
      ++calls === 1 ? new Promise((_resolve, reject) => (endOldWait = reject)) : Promise.resolve("emulator-5554"),
  };
  setBuiltinProvider(provider.id, provider);
  selectDevice(provider, { id: "avd:Pixel_9", name: "Pixel 9" });

  const first = startRun(install, undefined, undefined, { prepared: true });
  await vi.waitFor(() => expect(calls).toBe(1));
  const id = useRun.getState().sessions.at(-1)!.id;
  await stopSession(id);
  await startRun(install, id, undefined, { prepared: true });
  endOldWait(new DOMException("Pixel_9: the run was stopped", "AbortError"));
  await first;

  expect(ipc.runStart).toHaveBeenCalledTimes(1);
  expect(ipc.runStart.mock.calls[0]![0].env.ANDROID_SERIAL).toBe("emulator-5554");
  const session = useRun.getState().sessions.find((s) => s.id === id)!;
  expect(session.status).not.toBe("failed");
});

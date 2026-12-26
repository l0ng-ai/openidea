import { beforeEach, expect, it, vi } from "vitest";
import { useAndroidModules } from "@/platform/android";
import type { AndroidModule, RunConfig } from "@/platform/ipc";
import { provideNotificationService } from "@/workbench/contributions";
import { BUILTIN, selectDevice, setBuiltinProvider, type BuiltinDeviceProvider } from "./devices";
import { androidDebugRefused, debugAndroidRun, debugSourceRoots, installedApplicationId } from "./androidDebug";

const mocks = vi.hoisted(() => ({ startRun: vi.fn(), executeAction: vi.fn() }));
vi.mock("./store", () => ({ startRun: mocks.startRun }));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: mocks.executeAction,
}));
const remote = vi.hoisted(() => ({ value: false }));
vi.mock("@/platform/remote", async (original) => ({
  ...(await original<typeof import("@/platform/remote")>()),
  isRemoteWindow: () => remote.value,
}));

const app = {
  path: ":app",
  kind: "application",
  dir: "/p/app",
  applicationId: "com.example.notes.free.debug",
  sourceRoots: ["/p/app/src/main/kotlin", "/p/app/src/free/kotlin"],
} as AndroidModule;
const core = {
  path: ":core",
  kind: "library",
  dir: "/p/core",
  applicationId: null,
  sourceRoots: ["/p/core/src/main/kotlin"],
} as AndroidModule;
/** Another application of the project: its sources aren't the debugged app's. */
const wear = {
  path: ":wear",
  kind: "application",
  dir: "/p/wear",
  applicationId: "com.example.notes.wear",
  sourceRoots: ["/p/wear/src/main/kotlin"],
} as AndroidModule;
const config = {
  id: "android:app::app",
  name: "app",
  kind: "android",
  command: "adb",
  args: [],
  params: { module: ":app", launch: "default" },
  env: { ANDROID_SERIAL: "R5GL72BXTLY" },
} as unknown as RunConfig;
const notify = vi.fn();

/**
 * startRun whose process starts (it resolves) before the console hands over its lines, as the
 * run console does: `lines` arrive afterwards, in a later task. `exit` ends the run after them.
 */
function runPrints(lines: string[], runId: number | null = 7, exit = false) {
  mocks.startRun.mockImplementation(async (_c, _r, _b, options) => {
    setTimeout(() => {
      for (const l of lines) options.onSystemLine?.(l + "\n");
      if (exit) options.onExit?.(1, false);
    }, 20);
    return runId === null ? null : { runId };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.executeAction.mockResolvedValue(false);
  provideNotificationService({ notify });
  useAndroidModules.setState({ modules: [app, core, wear] });
});

it("reads the installed applicationId", () => {
  expect(installedApplicationId("Installing com.x.debug on R5GL72BXTLY: adb install -r -t /p/app.apk")).toBe(
    "com.x.debug",
  );
  expect(installedApplicationId("Building :app (freeDebug): ./gradlew :app:assembleFreeDebug")).toBeNull();
});

it("starts the run waiting for the debugger, then attaches to the installed app and stops it at the end", async () => {
  runPrints([
    "Installing com.example.notes.free.debug.x on R5GL72BXTLY: adb install -r -t /p/app/build/app.apk",
    "Launching on R5GL72BXTLY: adb shell am start -D -n com.example.notes.free.debug.x/com.example.notes.MainActivity",
  ]);
  await debugAndroidRun(config, false);
  expect(mocks.startRun.mock.calls[0]![3]).toMatchObject({
    launch: { params: { module: ":app", launch: "default", waitForDebugger: "1" } },
    prepareDevice: true,
    show: false,
  });
  expect(mocks.executeAction).toHaveBeenCalledWith("debug.androidApp", {
    request: {
      serial: "R5GL72BXTLY",
      applicationId: "com.example.notes.free.debug.x",
      activity: null,
      stopApp: true,
      module: app,
      sourceRoots: [...app.sourceRoots, ...core.sourceRoots],
      source: "local",
    },
    config,
    show: false,
    retry: expect.any(Function),
  });
  // Installing a missing debugger starts the app again: the failed session stopped it.
  mocks.executeAction.mock.calls[0]![1].retry();
  expect(mocks.executeAction).toHaveBeenLastCalledWith("run.debugConfig", { config, show: false });
});

it("attaches on the device the run started, which booted the chosen emulator", async () => {
  const provider: BuiltinDeviceProvider = {
    pluginId: BUILTIN,
    id: "android-devices",
    name: "Android",
    appliesTo: "^adb",
    runArgs: [],
    env: { ANDROID_SERIAL: "${device.id}" },
    list: async () => [],
  };
  setBuiltinProvider(provider.id, provider);
  selectDevice(provider, { id: "avd:Pixel_9", name: "Pixel 9" });
  try {
    runPrints(["Launching on emulator-5554: adb shell am start -D -n com.example.notes.free.debug/.MainActivity"]);
    await debugAndroidRun({ ...config, env: {} });
  } finally {
    setBuiltinProvider(provider.id, null);
  }
  expect(mocks.executeAction.mock.calls[0]![1].request.serial).toBe("emulator-5554");
});

it("only takes the app's and the library modules' sources", () => {
  expect(debugSourceRoots(app, [app, core, wear])).toEqual([...app.sourceRoots, ...core.sourceRoots]);
  expect(debugSourceRoots(wear, [app, core, wear])).toEqual([...wear.sourceRoots, ...core.sourceRoots]);
});

it("attaches nothing when the run ends before launching, and gives up on a launch line that never comes", async () => {
  runPrints(["Installing com.example.notes.free.debug on R5GL72BXTLY: adb install /a.apk"], 7, true);
  await debugAndroidRun(config);
  vi.useFakeTimers();
  try {
    runPrints([]);
    const pending = debugAndroidRun(config);
    await vi.advanceTimersByTimeAsync(5_000);
    await pending;
  } finally {
    vi.useRealTimers();
  }
  expect(mocks.executeAction).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledTimes(2);
  expect(notify.mock.calls[0]![0].body).toContain("didn't start the app");
});

it("attaches nothing when the run failed or launched nothing", async () => {
  runPrints(["Installing com.example.notes.free.debug on R5GL72BXTLY: adb install /a.apk"], null);
  await debugAndroidRun(config);
  runPrints(["Installed com.example.notes.free.debug; the configuration launches nothing"]);
  await debugAndroidRun(config);
  expect(mocks.executeAction).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify.mock.calls[0]![0].title).toContain("started nothing to debug");
});

it("asks for a device when none is chosen", async () => {
  await debugAndroidRun({ ...config, env: {} });
  expect(mocks.startRun).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledTimes(1);
});

it("refuses Debug in remote development before the device is prepared", async () => {
  remote.value = true;
  expect(await androidDebugRefused(config)).toBe(true);
  expect(notify.mock.calls[0]![0].body).toContain("don't run in remote development");
  remote.value = false;
  expect(await androidDebugRefused(config)).toBe(false);
});

it("refuses Debug without a debugger before anything starts, and debugs again once it is installed", async () => {
  mocks.executeAction.mockImplementation(async (_id, arg) => (arg?.done?.(false), true));
  expect(await androidDebugRefused(config, false)).toBe(true);
  const [id, arg] = mocks.executeAction.mock.calls[0]!;
  expect([id, arg.android]).toEqual(["debug.jvmAttachReady", true]);
  arg.retry();
  expect(mocks.executeAction).toHaveBeenLastCalledWith("run.debugConfig", { config, show: false });
});

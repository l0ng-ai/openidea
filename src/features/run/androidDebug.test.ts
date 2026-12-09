import { beforeEach, expect, it, vi } from "vitest";
import { useAndroidModules } from "@/platform/android";
import type { AndroidModule, RunConfig } from "@/platform/ipc";
import { provideNotificationService } from "@/workbench/contributions";
import { androidDebugRefused, debugAndroidRun, installedApplicationId } from "./androidDebug";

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
  dir: "/p/app",
  applicationId: "com.example.notes.free.debug",
  sourceRoots: ["/p/app/src/main/kotlin", "/p/app/src/free/kotlin"],
} as AndroidModule;
const core = {
  path: ":core",
  dir: "/p/core",
  applicationId: null,
  sourceRoots: ["/p/core/src/main/kotlin"],
} as AndroidModule;
const config = {
  id: "android:app::app",
  name: "app",
  kind: "android",
  params: { module: ":app", launch: "default" },
  env: { ANDROID_SERIAL: "R5GL72BXTLY" },
} as unknown as RunConfig;
const notify = vi.fn();

/** startRun that prints `lines` as the run's system lines, then starts its process. */
function runPrints(lines: string[], runId: number | null = 7) {
  mocks.startRun.mockImplementation(async (_c, _r, _b, options) => {
    for (const l of lines) options.onSystemLine?.(l + "\n");
    return runId === null ? null : { runId };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  provideNotificationService({ notify });
  useAndroidModules.setState({ modules: [app, core] });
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
    },
    config,
  });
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

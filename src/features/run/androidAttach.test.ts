import { beforeEach, expect, it, vi } from "vitest";
import { useAndroidModules, type AndroidAttachSource } from "@/platform/android";
import type { AndroidModule, AndroidRunTargets } from "@/platform/ipc";
import { provideNotificationService } from "@/workbench/contributions";
import { attachAndroidProcess } from "./androidAttach";
import { ANDROID_PROVIDER } from "./androidDevices";
import { BUILTIN, useDevices } from "./devices";

const mocks = vi.hoisted(() => ({ executeAction: vi.fn(), targets: vi.fn(), remote: false }));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: mocks.executeAction,
}));
vi.mock("@/platform/remote", async (original) => ({
  ...(await original<typeof import("@/platform/remote")>()),
  isRemoteWindow: () => mocks.remote,
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, androidRunTargets: mocks.targets } };
});

const module = (path: string, kind: string, applicationId: string | null) =>
  ({
    path,
    kind,
    dir: `/p${path.replace(":", "/")}`,
    applicationId,
    sourceRoots: [`/p${path.replace(":", "/")}/src`],
    variants: [{ name: "debug" }],
  }) as unknown as AndroidModule;
const app = module(":app", "application", "com.example.notes");
const wear = module(":wear", "application", "com.example.notes.wear");
const core = module(":core", "library", null);
const device = (serial: string, state = "device") => ({ serial, state, model: null });
const notify = vi.fn();

/** What the action hands to the debugger's dialog. */
async function source(): Promise<AndroidAttachSource> {
  await attachAndroidProcess();
  expect(mocks.executeAction).toHaveBeenLastCalledWith("debug.attachAndroid", expect.anything());
  return mocks.executeAction.mock.lastCall![1] as AndroidAttachSource;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.remote = false;
  provideNotificationService({ notify });
  useAndroidModules.setState({ modules: [app, wear, core] });
  useDevices.setState({ selected: {} });
  const targets = {
    devices: [device("PHONE1"), device("PHONE2", "unauthorized"), device("emulator-5554")],
    avds: [
      { name: "Pixel_9", displayName: "Pixel 9", apiLevel: 36, serial: "emulator-5554" },
      { name: "Pixel_8", displayName: "Pixel 8", apiLevel: 35, serial: null },
    ],
    avdError: null,
  } as unknown as AndroidRunTargets;
  mocks.targets.mockResolvedValue({ status: "ok", data: targets });
});

it("lists the online devices only, the one chosen in the device chooser first", async () => {
  const s = await source();
  expect(await s.devices()).toEqual([
    { serial: "PHONE1", name: "PHONE1" },
    { serial: "emulator-5554", name: "Pixel 9 (emulator-5554)" },
  ]);
  useDevices.setState({
    selected: {
      [`${BUILTIN}/${ANDROID_PROVIDER}`]: {
        id: "avd:Pixel_9",
        name: "Pixel 9",
        detail: null,
        group: null,
        running: true,
      },
    },
  });
  expect((await s.devices()).map((d) => d.serial)).toEqual(["emulator-5554", "PHONE1"]);
});

it("tells the project's apps by package, whatever their process is called", async () => {
  const s = await source();
  expect(s.ofProject({ pid: 1, name: "com.example.notes:remote", package: "com.example.notes" })).toBe(true);
  expect(s.ofProject({ pid: 1, name: "worker", package: "com.example.notes.wear" })).toBe(true);
  expect(s.ofProject({ pid: 1, name: "com.example.notes.x", package: "com.example.notes.x" })).toBe(false);
});

it("attaches with the sources of the app the process belongs to and its libraries", async () => {
  const s = await source();
  const process = { pid: 7, name: "com.example.notes.wear:sync", package: "com.example.notes.wear" };
  await s.attach("PHONE1", process);
  expect(mocks.executeAction).toHaveBeenLastCalledWith("debug.androidApp", {
    request: {
      serial: "PHONE1",
      applicationId: "com.example.notes.wear",
      activity: null,
      process,
      module: wear,
      sourceRoots: ["/p/wear/src", "/p/core/src"],
    },
  });
  // Another variant, or another project's app: the main module's.
  await s.attach("PHONE1", { pid: 8, name: "com.other", package: "com.other" });
  expect(mocks.executeAction.mock.lastCall![1]).toMatchObject({ request: { applicationId: "com.other", module: app } });
});

it("is refused in remote development, where adb is on this computer", async () => {
  mocks.remote = true;
  await attachAndroidProcess();
  expect(mocks.executeAction).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "warning" }));
});

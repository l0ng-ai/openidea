import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AndroidModule, AndroidRunTargets, DeviceProvider, ProjectInfo, RunConfig } from "@/platform/ipc";
import { commands } from "@/platform/ipc";
import { useAndroidModules } from "@/platform/android";
import { useProject } from "@/platform/project";
import {
  androidDeviceList,
  deviceTaskPattern,
  initAndroidDeviceProvider,
  launchAvd,
  stopEmulator,
} from "./androidDevices";
import { activate } from "./index";
import { DeviceChooser } from "./DeviceChooser";
import {
  BUILTIN,
  chosenDevice,
  onDevice,
  providerFor,
  refreshDevices,
  selectDevice,
  useDevices,
  withDevice,
} from "./devices";

let targets: AndroidRunTargets;

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      androidModules: vi.fn(async () => ({ status: "ok", data: [] })),
      androidRunTargets: vi.fn(async () => ({ status: "ok", data: targets })),
      androidLaunchAvd: vi.fn(async () => ({ status: "ok", data: null })),
      androidStopEmulator: vi.fn(async () => ({ status: "ok", data: null })),
      androidEmulatorExit: vi.fn(async () => ({ status: "ok", data: null })),
      pluginDeviceProviders: vi.fn(async () => ({ status: "ok", data: [] })),
      pluginDevices: vi.fn(async () => ({
        status: "ok",
        data: [{ id: "A1", name: "iPhone 17", group: "iOS Simulators", running: true }],
      })),
    },
  };
});

const dev = (serial: string, state = "device", model: string | null = null) => ({
  serial,
  state,
  model,
  product: null,
  device: null,
  transportId: null,
  source: "local",
});
const avd = (name: string, displayName: string, apiLevel: number | null, serial: string | null = null) => ({
  name,
  displayName,
  apiLevel,
  device: null,
  serial,
  source: "local",
});

const appModule = {
  path: ":app",
  kind: "application",
  variants: [{ name: "debug", buildType: "debug", flavors: [] }],
  selected: "debug",
} as unknown as AndroidModule;

const KEY = `${BUILTIN}/android-devices`;
const config = (args: string[]): RunConfig =>
  ({ id: "c", name: "c", kind: "gradle", command: "./gradlew", args, cwd: null, env: {}, params: {} }) as never;

let dispose: () => void = () => {};

beforeEach(() => {
  localStorage.clear();
  targets = { devices: [], avds: [], avdError: null };
  useProject.setState({ project: { root: "/p" } as ProjectInfo });
  useDevices.setState({ providers: [], builtins: [], devices: {}, loading: {}, errors: {}, selected: {} });
  useAndroidModules.setState({ modules: [appModule] });
  dispose = initAndroidDeviceProvider();
  vi.mocked(commands.androidRunTargets).mockImplementation(async () => ({ status: "ok", data: targets }));
  vi.mocked(commands.androidEmulatorExit).mockImplementation(async () => ({ status: "ok", data: null }));
  vi.mocked(commands.androidLaunchAvd).mockClear();
  vi.mocked(commands.androidStopEmulator).mockClear();
});
afterEach(() => {
  dispose();
  cleanup();
});

const provider = () => useDevices.getState().builtins[0]!;

describe("Android device list", () => {
  it("groups phones, running emulators and AVDs that are not running, each running AVD once", () => {
    const list = androidDeviceList({
      devices: [
        dev("R5GL72BXTLY", "device", "SM_F971Q"),
        dev("emulator-5554", "device", "sdk_gphone64_arm64"),
        dev("emulator-5556", "device"),
        dev("0123", "unauthorized"),
        dev("192.168.1.5:40000", "offline"),
      ],
      avds: [
        avd("Pixel_9", "Pixel 9", 35, "emulator-5554"),
        avd("Tablet", "Tablet", 34, "emulator-5556"),
        avd("Small", "Small", null),
        avd("P8", "Pixel 8 API 36", 36),
      ],
      avdError: null,
    });
    expect(list.map((d) => [d.group, d.id, d.name, d.detail, d.running])).toEqual([
      ["Physical Devices", "R5GL72BXTLY", "SM F971Q", null, true],
      ["Physical Devices", "0123", "0123", "Unauthorized: allow USB debugging on the device", false],
      ["Physical Devices", "192.168.1.5:40000", "192.168.1.5:40000", "Wi-Fi · Offline", false],
      ["Running Emulators", "avd:Pixel_9", "Pixel 9", "API 35 · emulator-5554", true],
      ["Running Emulators", "avd:Tablet", "Tablet", "API 34 · emulator-5556", true],
      ["Virtual Devices", "avd:Small", "Small", null, false],
      ["Virtual Devices", "avd:P8", "Pixel 8 API 36", null, false],
    ]);
  });

  it("lists an emulator whose AVD is unknown by its serial", () => {
    const [d] = androidDeviceList({ devices: [dev("emulator-5560", "offline")], avds: [], avdError: null });
    expect([d!.id, d!.group, d!.running]).toEqual(["emulator-5560", "Running Emulators", false]);
  });
});

describe("Android device provider", () => {
  it("is registered only in Android projects", () => {
    expect(useDevices.getState().builtins.map((p) => p.id)).toEqual(["android-devices"]);
    act(() => useAndroidModules.setState({ modules: [] }));
    expect(useDevices.getState().builtins).toEqual([]);
    const { container } = render(<DeviceChooser config={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the chooser without a configuration and picks the running device", async () => {
    targets = {
      devices: [dev("emulator-5554")],
      avds: [avd("Pixel_9", "Pixel 9", 35, "emulator-5554")],
      avdError: null,
    };
    render(<DeviceChooser config={undefined} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Pixel 9" })).toBeInTheDocument());
    expect(useDevices.getState().selected[KEY]?.id).toBe("avd:Pixel_9");
  });

  it("keeps an unplugged device chosen and shows it as disconnected", async () => {
    targets = { devices: [dev("R5GL72BXTLY", "device", "SM_F971Q")], avds: [], avdError: null };
    render(<DeviceChooser config={undefined} />);
    await waitFor(() => expect(useDevices.getState().selected[KEY]?.id).toBe("R5GL72BXTLY"));
    targets = { devices: [], avds: [], avdError: null };
    await act(() => refreshDevices(provider()));
    expect(useDevices.getState().selected[KEY]?.id).toBe("R5GL72BXTLY");
    const button = screen.getByRole("button", { name: "SM F971Q" });
    expect(button.querySelector("[data-disconnected]")).not.toBeNull();
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByText("SM F971Q · Disconnected")).toBeInTheDocument());
  });

  it("offers launch for a stopped AVD, stop for a running one, and says why AVDs are missing", async () => {
    targets = { devices: [], avds: [avd("Small", "Small", 34)], avdError: null };
    await refreshDevices(provider());
    const items = (id: string) =>
      provider().menuItems!({ id, name: id }).map((i) => ("action" in i ? i.action : "label" in i ? i.label : ""));
    expect(items("avd:Small")).toEqual(["run.androidLaunchAvd", "run.androidColdBootAvd", "run.androidPairWifi"]);
    targets = { devices: [dev("emulator-5554")], avds: [avd("Small", "Small", 34, "emulator-5554")], avdError: null };
    await refreshDevices(provider());
    expect(items("avd:Small")).toEqual(["run.androidStopEmulator", "run.androidPairWifi"]);
    // No emulator binary: the devices stay usable, the menu says why there are no AVDs.
    targets = { devices: [dev("R5")], avds: [], avdError: "the Android emulator was not found" };
    await refreshDevices(provider());
    expect(items("R5")).toEqual(["AVDs unavailable: the Android emulator was not found", "run.androidPairWifi"]);
    expect(useDevices.getState().devices[KEY]?.map((d) => d.id)).toEqual(["R5"]);
  });

  it("launches an AVD, chooses it once online, and stops it by its serial", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      targets = { devices: [dev("R5")], avds: [avd("Pixel_9", "Pixel 9", 35)], avdError: null };
      await refreshDevices(provider());
      expect(useDevices.getState().selected[KEY]?.id).toBe("R5");
      let polls = 0;
      vi.mocked(commands.androidRunTargets).mockImplementation(async () => {
        polls++;
        // Booting: listed offline without its AVD name first.
        targets =
          polls < 2
            ? {
                devices: [dev("R5"), dev("emulator-5554", "offline")],
                avds: [avd("Pixel_9", "Pixel 9", 35)],
                avdError: null,
              }
            : {
                devices: [dev("R5"), dev("emulator-5554")],
                avds: [avd("Pixel_9", "Pixel 9", 35, "emulator-5554")],
                avdError: null,
              };
        return { status: "ok", data: targets };
      });
      const launched = launchAvd("Pixel_9", true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await launched).toBe("emulator-5554");
      expect(commands.androidLaunchAvd).toHaveBeenCalledWith("Pixel_9", true);
      expect(useDevices.getState().selected[KEY]?.id).toBe("avd:Pixel_9");
      await stopEmulator("avd:Pixel_9");
      expect(commands.androidStopEmulator).toHaveBeenCalledWith("emulator-5554", "local");
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives runs the serial: ANDROID_SERIAL for Gradle device tasks, an AVD started first", async () => {
    targets = {
      devices: [dev("emulator-5554")],
      avds: [avd("Pixel_9", "Pixel 9", 35, "emulator-5554")],
      avdError: null,
    };
    await refreshDevices(provider());
    const install = config([":app:installDebug"]);
    expect(providerFor(config(["build"]))).toBeUndefined();
    expect(providerFor(install)?.id).toBe("android-devices");
    expect(chosenDevice(install)?.device.id).toBe("avd:Pixel_9");
    expect((await onDevice(install, "run")).env.ANDROID_SERIAL).toBe("emulator-5554");
    expect(withDevice(config(["connectedDebugAndroidTest"]), "debug").env.ANDROID_SERIAL).toBe("avd:Pixel_9");
  });

  it("keeps a remote source's serial distinct and passes both to runs", async () => {
    targets = {
      devices: [{ ...dev("REMOTE123", "device", "Remote Phone"), source: "remote:adb1" }],
      avds: [],
      avdError: null,
    };
    await refreshDevices(provider());
    const device = useDevices.getState().devices[KEY]![0]!;
    expect(device.id).toBe("remote:adb1|REMOTE123");
    selectDevice(provider(), device);
    const run = await onDevice(config([":app:installDebug"]), "run");
    expect(run.env).toMatchObject({ ANDROID_SERIAL: "REMOTE123", OPENIDEA_ADB_SOURCE: "remote:adb1" });
  });

  it("lists again before starting an AVD that the last listing showed stopped", async () => {
    targets = { devices: [], avds: [avd("Pixel_9", "Pixel 9", 35)], avdError: null };
    await refreshDevices(provider());
    selectDevice(
      provider(),
      useDevices.getState().devices[KEY]!.find((d) => d.id === "avd:Pixel_9")!,
    );
    // Started outside the IDE since that listing.
    targets = {
      devices: [dev("emulator-5554")],
      avds: [avd("Pixel_9", "Pixel 9", 35, "emulator-5554")],
      avdError: null,
    };
    expect((await onDevice(config([":app:installDebug"]), "run")).env.ANDROID_SERIAL).toBe("emulator-5554");
    expect(commands.androidLaunchAvd).not.toHaveBeenCalled();
  });

  it("gives an Android App configuration, and a run of adb, the chosen device", async () => {
    targets = {
      devices: [dev("emulator-5554")],
      avds: [avd("Pixel_9", "Pixel 9", 35, "emulator-5554")],
      avdError: null,
    };
    await refreshDevices(provider());
    const app = {
      ...config([]),
      kind: "android",
      command: "adb",
      params: { module: ":app", launch: "default", installFlags: "-r -t" },
    };
    expect(providerFor(app)?.id).toBe("android-devices");
    expect((await onDevice(app, "run")).env.ANDROID_SERIAL).toBe("emulator-5554");
    expect(providerFor({ ...config(["logcat"]), command: "adb" })?.id).toBe("android-devices");
    expect(providerFor({ ...config([]), command: "adbx" })).toBeUndefined();
  });

  it("works alongside a plugin provider, which wins for its own configurations", async () => {
    const plugin: DeviceProvider = {
      pluginId: "dotnet-mobile",
      id: "ios",
      name: "iOS Simulators",
      appliesTo: "-ios",
      runArgs: [],
      env: {},
    };
    useDevices.setState({ providers: [plugin] });
    expect(providerFor(config(["-f", "net10.0-ios"]))).toBe(plugin);
    expect(providerFor(config([":app:installDebug"]))?.pluginId).toBe(BUILTIN);
    await refreshDevices(plugin);
    expect(useDevices.getState().devices["dotnet-mobile/ios"]?.[0]?.id).toBe("A1");
    expect(commands.pluginDevices).toHaveBeenCalledWith("dotnet-mobile", "ios");
  });
});

describe("what runs on the chosen Android device", () => {
  const flavored = {
    ...appModule,
    variants: ["freeDebug", "paidRelease"].map((name) => ({ name, buildType: "debug", flavors: [] })),
  } as AndroidModule;
  const core = { ...appModule, path: ":core", kind: "library" } as AndroidModule;
  const pattern = new RegExp(deviceTaskPattern([flavored, core]));

  it("is the Android Gradle plugin's device tasks of the synced variants, never a JVM task", () => {
    for (const line of [
      "./gradlew installFreeDebug",
      "./gradlew :app:installFreeDebug",
      "./gradlew :app:uninstallPaidRelease",
      "./gradlew connectedFreeDebugAndroidTest --info",
      "./gradlew :core:connectedDebugAndroidTest",
    ])
      expect(pattern.test(line), line).toBe(true);
    for (const line of [
      "./gradlew installDist",
      "./gradlew :cli:installDist",
      "./gradlew installShadowDist",
      "./gradlew :app:installDist",
      "./gradlew installFreeDebugX",
      "./gradlew :app:assembleFreeDebug",
      "./gradlew :cli:installFreeDebug",
      "./gradlew test",
    ])
      expect(pattern.test(line), line).toBe(false);
    expect(new RegExp(deviceTaskPattern([])).test("./gradlew installDebug"), "no modules: nothing").toBe(false);
  });

  it("follows the synced modules", () => {
    expect(providerFor(config([":app:installDebug"]))?.id).toBe("android-devices");
    expect(providerFor(config(["installDist"])), "a JVM task never boots an emulator").toBeUndefined();
    act(() => useAndroidModules.setState({ modules: [flavored] }));
    expect(providerFor(config([":app:installDebug"]))).toBeUndefined();
    expect(providerFor(config([":app:installFreeDebug"]))?.id).toBe("android-devices");
  });

  it("greys the chooser out for a configuration that doesn't run on a device", async () => {
    targets = { devices: [dev("R5", "device", "Pixel_8")], avds: [], avdError: null };
    const { rerender } = render(<DeviceChooser config={config(["test"])} />);
    const button = await screen.findByRole("button", { name: "Pixel 8" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button.getAttribute("data-tooltip") ?? button.getAttribute("aria-description") ?? "").toContain(
      "doesn't run on a device",
    );
    fireEvent.click(button);
    expect(screen.queryByRole("menu")).toBeNull();
    rerender(<DeviceChooser config={config([":app:installDebug"])} />);
    expect(screen.getByRole("button", { name: "Pixel 8" })).not.toHaveAttribute("aria-disabled");
    rerender(<DeviceChooser config={undefined} />);
    expect(screen.getByRole("button", { name: "Pixel 8" })).not.toHaveAttribute("aria-disabled");
  });
});

describe("waiting for a started AVD", () => {
  // Never online: the emulator stays offline.
  const booting = () => {
    targets = { devices: [dev("emulator-5554", "offline")], avds: [avd("Pixel_9", "Pixel 9", 35)], avdError: null };
  };

  it("stops when the run is stopped", async () => {
    booting();
    const stop = new AbortController();
    const waiting = launchAvd("Pixel_9", false, stop.signal);
    stop.abort();
    await expect(waiting).rejects.toThrow();
    expect(useDevices.getState().selected[KEY]).toBeUndefined();
  });

  it("chooses nothing when the run is stopped during the poll that finds it online", async () => {
    let answer: () => void = () => {};
    vi.mocked(commands.androidRunTargets).mockImplementation(
      () => new Promise((r) => (answer = () => r({ status: "ok", data: targets }))),
    );
    // Chosen already: the listing itself then picks nothing.
    selectDevice(provider(), { id: "1A2B", name: "Pixel 8" } as never);
    targets = {
      devices: [dev("emulator-5554")],
      avds: [avd("Pixel_9", "Pixel 9", 35, "emulator-5554")],
      avdError: null,
    };
    const stop = new AbortController();
    const waiting = launchAvd("Pixel_9", false, stop.signal);
    const failed = expect(waiting).rejects.toThrow();
    await vi.waitFor(() => expect(commands.androidRunTargets).toHaveBeenCalled());
    stop.abort();
    answer();
    await failed;
    expect(useDevices.getState().selected[KEY]?.id).toBe("1A2B");
  });

  it("stops when the emulator exits, with what it printed", async () => {
    booting();
    vi.mocked(commands.androidEmulatorExit).mockImplementation(async () => ({
      status: "ok",
      data: "PANIC: Broken AVD system path",
    }));
    await expect(launchAvd("Pixel_9", false)).rejects.toThrow("PANIC: Broken AVD system path");
  });

  it("stops when the project changes, and chooses nothing in the other one", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      booting();
      const waiting = launchAvd("Pixel_9", false);
      const failed = expect(waiting).rejects.toThrow("the project was closed");
      useProject.setState({ project: { root: "/other" } as ProjectInfo });
      targets = {
        devices: [dev("emulator-5554")],
        avds: [avd("Pixel_9", "Pixel 9", 35, "emulator-5554")],
        avdError: null,
      };
      await vi.advanceTimersByTimeAsync(5000);
      await failed;
      expect(useDevices.getState().selected[KEY]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("with the toolbar hidden", () => {
  it("runs use the device chosen for the open project, without a RunWidget", async () => {
    dispose(); // only the feature's own registration
    localStorage.setItem("openidea.run.device:/p", JSON.stringify({ [KEY]: { id: "P1", name: "Phone 1" } }));
    localStorage.setItem("openidea.run.device:/q", JSON.stringify({ [KEY]: { id: "Q1", name: "Phone 2" } }));
    targets = { devices: [dev("P1"), dev("Q1")], avds: [], avdError: null };
    const deactivate = activate();
    try {
      useAndroidModules.setState({ modules: [appModule] });
      const install = config([":app:installDebug"]);
      await waitFor(() => expect(chosenDevice(install)?.device.id).toBe("P1"));
      expect((await onDevice(install, "run")).env.ANDROID_SERIAL).toBe("P1");

      useProject.setState({ project: { root: "/q" } as ProjectInfo });
      useAndroidModules.setState({ modules: [appModule] });
      await waitFor(() => expect(chosenDevice(install)?.device.id).toBe("Q1"));
    } finally {
      deactivate();
    }
    expect(useDevices.getState().builtins).toEqual([]);
  });
});

describe("preparing a run while devices change", () => {
  const install = config([":app:installDebug"]);
  const running = (serial = "emulator-5554"): AndroidRunTargets => ({
    devices: [dev(serial)],
    avds: [avd("Pixel_9", "Pixel 9", 35, serial)],
    avdError: null,
  });
  const choose = () => selectDevice(provider(), { id: "avd:Pixel_9", name: "Pixel 9" } as never);

  it("starts the AVD again when its emulator was closed since the last listing", async () => {
    targets = running();
    await refreshDevices(provider());
    choose();
    targets = { devices: [], avds: [avd("Pixel_9", "Pixel 9", 35)], avdError: null };
    vi.mocked(commands.androidLaunchAvd).mockImplementationOnce(async () => {
      targets = running("emulator-5556");
      return { status: "ok", data: null };
    });
    expect((await onDevice(install, "run")).env.ANDROID_SERIAL).toBe("emulator-5556");
    expect(commands.androidLaunchAvd).toHaveBeenCalledTimes(1);
  });

  it("waits for an emulator that is still booting instead of starting a second one", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      targets = { ...running(), devices: [dev("emulator-5554", "offline")] };
      choose();
      let serial: string | undefined;
      const run = onDevice(install, "run").then((c) => (serial = c.env.ANDROID_SERIAL));
      await vi.advanceTimersByTimeAsync(1000);
      expect(serial).toBeUndefined();
      targets = running();
      await vi.advanceTimersByTimeAsync(5000);
      await run;
      expect(serial).toBe("emulator-5554");
      expect(commands.androidLaunchAvd).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the newest listing's serials when an older one answers last", async () => {
    let answerOld: () => void = () => {};
    vi.mocked(commands.androidRunTargets).mockImplementationOnce(
      () => new Promise((r) => (answerOld = () => r({ status: "ok", data: running("emulator-5554") }))),
    );
    const old = refreshDevices(provider());
    targets = running("emulator-5556");
    await refreshDevices(provider());
    answerOld();
    await old;
    await stopEmulator("avd:Pixel_9");
    expect(commands.androidStopEmulator).toHaveBeenCalledWith("emulator-5556", "local");
  });

  it("drops the serials of a listing that ends in another project", async () => {
    targets = running("emulator-5554");
    await refreshDevices(provider());
    let answer: () => void = () => {};
    vi.mocked(commands.androidRunTargets).mockImplementationOnce(
      () => new Promise((r) => (answer = () => r({ status: "ok", data: running("emulator-5556") }))),
    );
    const listing = refreshDevices(provider());
    useProject.setState({ project: { root: "/other" } as ProjectInfo });
    answer();
    await listing;
    await stopEmulator("avd:Pixel_9");
    expect(commands.androidStopEmulator).toHaveBeenCalledWith("emulator-5554", "local");
  });

  it("fails when the devices cannot be listed, instead of using the last serial", async () => {
    targets = running();
    await refreshDevices(provider());
    choose();
    vi.mocked(commands.androidRunTargets).mockImplementationOnce(async () => {
      throw new Error("adb was not found");
    });
    await expect(onDevice(install, "run")).rejects.toThrow("adb was not found");
    expect(commands.androidLaunchAvd).not.toHaveBeenCalled();
  });

  it("waits for a newer listing that started meanwhile, and uses its serial", async () => {
    targets = running("emulator-5554");
    await refreshDevices(provider());
    choose();
    const answers: ((serial: string) => void)[] = [];
    const later = () =>
      new Promise<{ status: "ok"; data: AndroidRunTargets }>((r) =>
        answers.push((serial) => r({ status: "ok", data: running(serial) })),
      );
    vi.mocked(commands.androidRunTargets).mockImplementationOnce(later).mockImplementationOnce(later);
    let serial: string | undefined;
    const run = onDevice(install, "run").then((c) => (serial = c.env.ANDROID_SERIAL));
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    const newer = refreshDevices(provider());
    answers[0]!("emulator-5554");
    await new Promise((r) => setTimeout(r, 20));
    expect(serial).toBeUndefined();
    answers[1]!("emulator-5556");
    await Promise.all([run, newer]);
    expect(serial).toBe("emulator-5556");
  });

  it("starts nothing when the run is stopped or the project changes while listing", async () => {
    choose();
    targets = { devices: [], avds: [avd("Pixel_9", "Pixel 9", 35)], avdError: null };
    const stop = new AbortController();
    const stopped = onDevice(install, "run", stop.signal);
    stop.abort();
    await expect(stopped).rejects.toThrow();
    const left = onDevice(install, "run");
    useProject.setState({ project: { root: "/other" } as ProjectInfo });
    await expect(left).rejects.toThrow("the project was closed");
    expect(commands.androidLaunchAvd).not.toHaveBeenCalled();
  });

  it("keeps the stored choice when a listing ends before the choices are restored", async () => {
    selectDevice(provider(), { id: "1A2B", name: "Pixel 8" } as never);
    useDevices.setState({ selected: {} }); // a new window: `loadDeviceProviders` has not answered yet
    targets = { ...running(), devices: [dev("emulator-5554"), dev("1A2B", "offline", "Pixel_8")] };
    await refreshDevices(provider());
    expect(useDevices.getState().selected[KEY]?.id).toBe("1A2B");
  });

  it("applies to Gradle configurations only, not a script that mentions the task", () => {
    const shell = (command: string) => ({ ...install, kind: "shell", command, args: ["installDebug"] }) as RunConfig;
    expect(providerFor(shell("echo"))).toBeUndefined();
    expect(providerFor(shell("./gradlew"))?.id).toBe("android-devices");
    expect(providerFor(shell("C:\\app\\gradlew.bat"))?.id).toBe("android-devices");
  });
});

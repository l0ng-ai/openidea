import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AndroidModule, RunConfig } from "@/platform/ipc";
import { commands } from "@/platform/ipc";
import { useAndroidModules } from "@/platform/android";
import { registerAction } from "@/platform/actions";
import { useRemote } from "@/platform/remote";
import { provideNotificationService, type NotificationService } from "@/workbench/contributions";
import { androidRecovery, androidType, offerLogcat } from "./androidType";
import { defaultSelection } from "./store";

const confirm = vi.fn(async () => true);
vi.mock("@/workbench/messages", async (orig) => ({ ...(await orig<object>()), confirm: () => confirm() }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: { ...real.commands, androidUninstall: vi.fn(async () => ({ status: "ok", data: null })) },
  };
});

const module = (path: string, kind: string, selected = "freeDebug") =>
  ({ path, kind, selected, variants: [] }) as unknown as AndroidModule;

const app = (params: Record<string, string> = {}, env: Record<string, string> = {}): RunConfig =>
  ({
    id: "android:app::app",
    name: "app",
    kind: "android",
    command: "adb",
    args: [],
    cwd: "app",
    env,
    params: { module: ":app", launch: "default", installFlags: "-r -t", ...params },
  }) as never;

const field = (key: string) => androidType.fields.find((f) => f.key === key)!;

type Notification = Parameters<NotificationService["notify"]>[0];
let notified: Notification[] = [];
const disposers: (() => void)[] = [];

beforeEach(() => {
  notified = [];
  provideNotificationService({ notify: (n: Notification) => void notified.push(n) } as never);
  confirm.mockClear();
  vi.mocked(commands.androidUninstall).mockClear();
});

afterEach(() => {
  disposers.splice(0).forEach((d) => d());
  useAndroidModules.setState({ modules: [] });
});

describe("Android App configuration editor", () => {
  it("offers the synced app modules, with their selected variant", async () => {
    useAndroidModules.setState({
      modules: [
        module(":app", "application"),
        module(":core", "library", "debug"),
        module(":wear", "application", "debug"),
      ],
    });
    expect(await field("module").loadOptions!(":app")).toEqual([
      { value: ":app", label: ":app", detail: "freeDebug" },
      { value: ":wear", label: ":wear", detail: "debug" },
    ]);
    // A module the last sync no longer has stays visible as chosen.
    expect((await field("module").loadOptions!(":gone")).at(-1)).toEqual({
      value: ":gone",
      label: ":gone",
      detail: "",
    });
  });

  it("shows the fields of the chosen launch only", () => {
    const shown = (launch: string) =>
      androidType.fields.filter((f) => !f.visible || f.visible({ launch })).map((f) => f.key);
    expect(shown("default")).toEqual(["module", "launch", "amFlags", "installFlags"]);
    expect(shown("activity")).toEqual(["module", "launch", "activity", "amFlags", "installFlags"]);
    expect(shown("deepLink")).toEqual(["module", "launch", "deepLink", "amFlags", "installFlags"]);
    expect(shown("nothing")).toEqual(["module", "launch", "installFlags"]);
    expect(androidType.defaults).toEqual({ launch: "default", installFlags: "-r -t" });
  });

  it("runs adb once a module is chosen, and is the configuration selected first", () => {
    expect(androidType.commandLine({ module: ":app" })).toEqual({ command: "adb", args: [] });
    expect(androidType.commandLine({})).toBeNull();
    const gradle = { ...app(), id: "gradle:build", name: "gradle build", kind: "gradle" } as RunConfig;
    expect(defaultSelection([gradle, app()])?.kind).toBe("android");
  });
});

describe("in remote development", () => {
  afterEach(() => useRemote.setState({ session: null }));

  it("refuses the run: the chooser's devices are this computer's, the build and adb the host's", async () => {
    expect(await androidType.prepareLaunch!(app())).toEqual(app());
    useRemote.setState({ session: { root: "/remote/app" } as never });
    await expect(androidType.prepareLaunch!(app())).rejects.toThrow(/don't run in remote development yet/);
  });
});

describe("a failed install", () => {
  const incompatible =
    "The app on the device is signed with a different key than this build (INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package com.example.notes signatures do not match newer version; ignoring!).\nUninstall com.example.notes.free.debug from R5GL72BXTLY and run again: this deletes the app's data on the device.";

  it("offers to uninstall the installed app, after a confirmation, and runs again", async () => {
    const runConfig = vi.fn();
    disposers.push(registerAction({ id: "run.runConfig", title: "Run", run: ({ arg }) => runConfig(arg) }));
    const recovery = androidRecovery(incompatible, app());
    expect(recovery.body).toBe(incompatible);
    expect(recovery.actions.map((a) => a.label)).toEqual(["Uninstall and Run…"]);
    recovery.actions[0]!.run();
    await vi.waitFor(() => expect(runConfig).toHaveBeenCalledWith("android:app::app"));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(commands.androidUninstall).toHaveBeenCalledWith("R5GL72BXTLY", "com.example.notes.free.debug", "local");
  });

  it("does nothing when the uninstall is not confirmed", async () => {
    confirm.mockResolvedValueOnce(false);
    androidRecovery(incompatible, app()).actions[0]!.run();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(commands.androidUninstall).not.toHaveBeenCalled();
  });

  it("keeps the shared recovery for other failures", () => {
    const sdk = androidRecovery("The Android SDK was not found", app());
    expect(sdk.actions.map((a) => a.label)).toEqual(["Android SDK Settings…"]);
    expect(androidRecovery("The Gradle build of :app failed", app()).actions).toEqual([]);
  });
});

describe("after the app started", () => {
  it("offers its log in Logcat on the run's device", () => {
    const show = vi.fn();
    disposers.push(registerAction({ id: "logcat.showAppLog", title: "Logcat", run: ({ arg }) => show(arg) }));
    offerLogcat(app({}, { ANDROID_SERIAL: "R5GL72BXTLY" }));
    expect(notified).toHaveLength(1);
    expect(notified[0]!.title).toBe("app is running on R5GL72BXTLY");
    notified[0]!.actions![0]!.run();
    expect(show).toHaveBeenCalledWith({ serial: "R5GL72BXTLY", source: "local" });
  });

  it("offers nothing without a launch, a device or a Logcat", () => {
    disposers.push(registerAction({ id: "logcat.showAppLog", title: "Logcat", run: () => {} }));
    offerLogcat(app({ launch: "nothing" }, { ANDROID_SERIAL: "R5" }));
    offerLogcat(app());
    offerLogcat({ ...app({}, { ANDROID_SERIAL: "R5" }), kind: "gradle" });
    expect(notified).toHaveLength(0);
    disposers.splice(0).forEach((d) => d());
    offerLogcat(app({}, { ANDROID_SERIAL: "R5" }));
    expect(notified).toHaveLength(0);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlutterDevice, RunConfig } from "@/platform/ipc";
import { provideNotificationService } from "@/workbench/contributions";
import { matchFlutterDevice, parseFlutterRun, useFlutterDevices } from "@/workbench/flutterDevices";
import { supportsHotReload } from "./flutterHotReload";
import { isFlutterMachineRun } from "./flutterMachine";
import { flutterType } from "./flutterType";
import { formParams } from "./types";

const device = (id: string, name: string, unavailable: string | null = null): FlutterDevice => ({
  id,
  name,
  platformType: null,
  category: "mobile",
  emulator: false,
  unavailable,
});

const config = (args: string[]): RunConfig => ({
  id: "flutter:run",
  name: "flutter run",
  kind: "flutter",
  command: "flutter",
  args: ["run", "-t", "lib/main.dart", ...args],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: "dart",
});

describe("Flutter run configurations", () => {
  const notify = vi.fn();

  beforeEach(() => {
    notify.mockClear();
    provideNotificationService({ notify });
    useFlutterDevices.setState({
      preferred: "macos",
      list: { status: { kind: "ready" }, devices: [device("macos", "macOS"), device("X1", "Pixel", "unauthorized")] },
    });
  });
  afterEach(() => useFlutterDevices.setState({ preferred: null, list: null }));

  it("builds the command line from the form and reads it back", () => {
    const params = {
      entry: "lib/dev.dart",
      device: "chrome",
      mode: "profile",
      flavor: "dev",
      arguments: "--dart-define=KEY=value",
    };
    const line = flutterType.commandLine(params)!;
    expect(line).toEqual({
      command: "flutter",
      args: ["run", "-t", "lib/dev.dart", "-d", "chrome", "--profile", "--flavor=dev", "--dart-define=KEY=value"],
    });
    expect(flutterType.paramsFrom!({ ...config([]), ...line })).toEqual(params);
    expect(flutterType.commandLine({ entry: "lib/main.dart", mode: "" })!.args).toEqual(["run", "-t", "lib/main.dart"]);
  });

  it("hot reloads only in debug mode", () => {
    const withMode = (mode: string) => ({ ...config([]), ...flutterType.commandLine({ mode, flavor: "dev" })! });
    expect(supportsHotReload(withMode(""))).toBe(true);
    expect(supportsHotReload(withMode("profile"))).toBe(false);
    expect(supportsHotReload(withMode("release"))).toBe(false);
  });

  it("reproduces the command line of an imported Flutter plugin configuration", () => {
    // What the JetBrains importer stores for a configuration with Additional attach args.
    const params = {
      entry: "lib/main_dev.dart",
      flavor: "dev",
      arguments: '--dart-define=API="https://dev.example" --verbose',
      attachArgs: "--debug-port 9000",
    };
    expect(flutterType.commandLine(params)!.args).toEqual([
      "run",
      "-t",
      "lib/main_dev.dart",
      "--flavor=dev",
      "--dart-define=API=https://dev.example",
      "--verbose",
    ]);
  });

  it("reads the build mode and flavor from any spelling", () => {
    const params = flutterType.paramsFrom!(config(["--debug", "--flavor", "staging", "--release", "-v"]));
    expect(params).toEqual({ entry: "lib/main.dart", mode: "release", flavor: "staging", arguments: "-v" });
  });

  it("reads the = spellings back into the form without repeating them on save", () => {
    const args = ["run", "--target=lib/dev.dart", "--device-id=chrome", "--dart-define=CFG=dev.dart"];
    const params = flutterType.paramsFrom!({ ...config([]), args })!;
    expect(params).toEqual({ entry: "lib/dev.dart", device: "chrome", arguments: "--dart-define=CFG=dev.dart" });
    expect(flutterType.commandLine(params)!.args).toEqual([
      "run",
      "-t",
      "lib/dev.dart",
      "-d",
      "chrome",
      "--dart-define=CFG=dev.dart",
    ]);
  });

  it.each(["-t", "--target=child.dart", "-d", "--device-id=child", "--release", "--flavor", "--flavor=child"])(
    "keeps %s as a Dart app argument when reopening the Flutter form",
    (value) => {
      const extra = ["--dart-entrypoint-args", value, "--verbose"];
      const c = config(["-d", "macos", "--profile", "--flavor=prod", ...extra]);
      const params = formParams(c, flutterType);
      expect(params).toEqual({
        entry: "lib/main.dart",
        device: "macos",
        mode: "profile",
        flavor: "prod",
        arguments: extra.join(" "),
      });
      expect(flutterType.commandLine(params!)!.args).toEqual(c.args);
      expect(parseFlutterRun(c.args).rest).toEqual(["--profile", "--flavor=prod", ...extra]);
    },
  );

  it("ignores app flags for hot reload and still sees real flags after the pairs", () => {
    const args = ["--dart-entrypoint-args", "--release", "--dart-entrypoint-args", "--no-hot"];
    expect(supportsHotReload(config(args))).toBe(true);
    expect(supportsHotReload(config([...args, "--release"]))).toBe(false);
  });

  it("adds the tool's --machine flag even when the app receives the same argument", async () => {
    const c = config(["--dart-entrypoint-args", "--machine"]);
    expect(isFlutterMachineRun(c)).toBe(false);
    const launch = await flutterType.prepareLaunch!(c);
    expect(launch.args).toEqual([...c.args, "-d", "macos", "--machine"]);
    expect(isFlutterMachineRun(launch)).toBe(true);
  });

  it("runs on the toolbar's device, with --machine", async () => {
    const launch = await flutterType.prepareLaunch!(config([]));
    expect(launch.args.slice(-3)).toEqual(["-d", "macos", "--machine"]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("keeps a pinned device and warns when it is not connected", async () => {
    const pinned = config(["-d", "X1"]);
    expect((await flutterType.prepareLaunch!(pinned)).args).toEqual([...pinned.args, "--machine"]);
    const machine = config(["-d", "X1", "--machine"]);
    expect((await flutterType.prepareLaunch!(machine)).args).toEqual(machine.args);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "warning", key: "flutter.pinnedDevice" }));
  });

  it("does not warn before discovery has finished", async () => {
    useFlutterDevices.setState({ list: { status: { kind: "starting" }, devices: [] } });
    await flutterType.prepareLaunch!(config(["-d", "macos"]));
    expect(notify).not.toHaveBeenCalled();
  });

  it("matches a pinned device the way flutter -d does", () => {
    const devices = [device("00008110-AB", "Sam's iPhone"), device("macos", "macOS")];
    expect(matchFlutterDevice("MACOS", devices)?.id).toBe("macos");
    expect(matchFlutterDevice("sam", devices)?.id).toBe("00008110-AB");
    expect(matchFlutterDevice("00008110", devices)?.id).toBe("00008110-AB");
    expect(matchFlutterDevice("chrome", devices)).toBeNull();
  });

  it("round-trips canonical Flutter args normalized from VS Code launch.json", () => {
    const prod = config(["--flavor=prod"]);
    const prodParams = formParams(prod, flutterType);
    expect(prodParams).toEqual({ entry: "lib/main.dart", flavor: "prod", arguments: "" });
    expect(flutterType.commandLine(prodParams!)?.args).toEqual(prod.args);

    const devLlm = config(["--flavor=dev", "--dart-define=LLM_BASE_URL=http://localhost:8000"]);
    const devLlmParams = formParams(devLlm, flutterType);
    expect(devLlmParams).toEqual({
      entry: "lib/main.dart",
      flavor: "dev",
      arguments: "--dart-define=LLM_BASE_URL=http://localhost:8000",
    });
    expect(flutterType.commandLine(devLlmParams!)?.args).toEqual(devLlm.args);
  });
});

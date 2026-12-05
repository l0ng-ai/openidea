import { beforeEach, describe, expect, it } from "vitest";
import type { DeviceProvider, RunConfig } from "@/platform/ipc";
import { providerFor, selectDevice, useDevices, withDevice } from "./devices";

const sims: DeviceProvider = {
  pluginId: "dotnet-mobile",
  id: "ios-simulators",
  name: "iOS Simulators",
  appliesTo: "net\\d+\\.\\d+-ios",
  runArgs: ["--device", "${device.id}"],
  env: { SIMULATOR_UDID: "${device.id}", SIMULATOR_NAME: "${device.name}" },
};

const cfg = (args: string[], params: Record<string, string> = {}): RunConfig => ({
  id: "app",
  name: "App.iOS",
  kind: "dotnet",
  command: "dotnet",
  args,
  cwd: null,
  env: { KEEP: "1" },
  detected: true,
  isTest: false,
  debugAdapter: "dotnet-mobile",
  params,
});

const ios = cfg(["run", "--project", "App.iOS/App.iOS.csproj"], { framework: "net10.0-ios" });

describe("run devices", () => {
  beforeEach(() => useDevices.setState({ providers: [sims], selected: {} }));

  it("applies to configurations whose command line or parameters match", () => {
    expect(providerFor(ios)).toBe(sims);
    expect(providerFor(cfg(["run", "-f", "net9.0-ios"]))).toBe(sims);
    expect(providerFor(cfg(["run"], { framework: "net10.0-android" }))).toBeUndefined();
    useDevices.setState({ providers: [{ ...sims, appliesTo: "(" }] });
    expect(providerFor(ios), "an invalid pattern matches nothing").toBeUndefined();
  });

  it("runs on the chosen device: arguments for runs, environment for both", () => {
    expect(withDevice(ios, "run"), "nothing chosen yet").toBe(ios);
    selectDevice(sims, { id: "A1", name: "iPhone 17 Pro", detail: null, group: "iOS 26.0", running: true });
    const run = withDevice(ios, "run");
    expect(run.args.slice(-2)).toEqual(["--device", "A1"]);
    expect(run.env).toEqual({ KEEP: "1", SIMULATOR_UDID: "A1", SIMULATOR_NAME: "iPhone 17 Pro" });
    const debug = withDevice(ios, "debug");
    expect(debug.args).toEqual(ios.args);
    expect(debug.env.SIMULATOR_UDID).toBe("A1");
  });
});

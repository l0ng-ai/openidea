import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { flutterInstanceKey, sameRunInstance, useFlutterDevices } from "./flutterDevices";

const config = (p: Partial<RunConfig> = {}): RunConfig => ({
  id: "flutter:run",
  name: "flutter run",
  kind: "flutter",
  command: "flutter",
  args: ["run", "-t", "lib/main.dart"],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: "dart",
  ...p,
});

const device = { platformType: null, category: "mobile", emulator: true, unavailable: null };

describe("one configuration on several Flutter devices", () => {
  beforeEach(() =>
    useFlutterDevices.setState({
      preferred: "emulator-5554",
      list: {
        status: { kind: "ready" },
        devices: [
          { ...device, id: "emulator-5554", name: "Pixel 7" },
          { ...device, id: "emulator-5556", name: "Pixel 8" },
        ],
      },
    }),
  );
  afterEach(() => useFlutterDevices.setState({ preferred: null, list: null }));

  it("keys a run by the device it is pinned to, else by the toolbar's", () => {
    expect(flutterInstanceKey(config())).toBe("emulator-5554");
    expect(flutterInstanceKey(config({ args: ["run", "-d", "emulator-5556"] }))).toBe("emulator-5556");
    expect(flutterInstanceKey(config({ kind: "shell", command: "true" }))).toBeNull();
  });

  it("treats runs on different devices as separate instances", () => {
    const first = config({ args: ["run", "-t", "lib/main.dart", "-d", "emulator-5554", "--machine"] });
    const second = config({ args: ["run", "-t", "lib/main.dart", "-d", "emulator-5556", "--machine"] });
    expect(sameRunInstance(first, second)).toBe(false);
    expect(sameRunInstance(first, { ...first })).toBe(true);
  });

  it("still tells two configurations apart, and leaves other kinds to their id", () => {
    expect(sameRunInstance(config(), config({ id: "other" }))).toBe(false);
    const shell = config({ kind: "shell", command: "true", args: [] });
    expect(sameRunInstance(shell, { ...shell })).toBe(true);
  });
});

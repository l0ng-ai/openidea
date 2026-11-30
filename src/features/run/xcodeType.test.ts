import { afterEach, describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { useIosSimulators } from "@/workbench/iosSimulators";
import { xcodeType } from "./xcodeType";

describe("Xcode run configurations", () => {
  it("name what is built the way detection does", () => {
    expect(xcodeType.commandLine({ container: "App.xcworkspace", scheme: "App", configuration: "Staging" })).toEqual({
      command: "xcodebuild",
      args: ["-workspace", "App.xcworkspace", "-scheme", "App", "-configuration", "Staging"],
    });
    expect(xcodeType.commandLine({ container: "App.xcodeproj", scheme: "App", simulator: "U1" })!.args).toEqual([
      "-project",
      "App.xcodeproj",
      "-scheme",
      "App",
    ]);
    expect(xcodeType.commandLine({ container: "App.xcodeproj" })).toBeNull();
  });

  describe("launch", () => {
    afterEach(() => useIosSimulators.setState({ list: null, preferred: null }));
    const config = (simulator?: string) =>
      ({
        kind: "xcode",
        params: { container: "App.xcodeproj", scheme: "App", ...(simulator ? { simulator } : {}) },
      }) as unknown as RunConfig;
    const sim = (udid: string) => ({ udid, name: udid, runtime: "iOS 27.0", state: "Shutdown", physical: false });

    it("runs an unpinned configuration on the toolbar's simulator", async () => {
      useIosSimulators.setState({ list: [sim("A"), sim("B")], preferred: "B" });
      expect((await xcodeType.prepareLaunch!(config())).params?.simulator).toBe("B");
    });

    it("keeps a pinned simulator", async () => {
      useIosSimulators.setState({ list: [sim("A")], preferred: "A" });
      expect((await xcodeType.prepareLaunch!(config("U1"))).params?.simulator).toBe("U1");
    });

    it("leaves the choice to the host when no simulator is listed", async () => {
      expect((await xcodeType.prepareLaunch!(config())).params?.simulator).toBe("");
    });
  });
});

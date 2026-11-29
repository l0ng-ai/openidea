import { describe, expect, it, vi } from "vitest";
import type { IosSimulator, RunConfig } from "@/platform/ipc";
import { iosSimulatorFor, useIosSimulators } from "./iosSimulators";

vi.mock("./contributions", () => ({ notifications: () => ({ notify: vi.fn() }) }));

const sim = (udid: string, state = "Shutdown"): IosSimulator => ({ udid, name: udid, runtime: "iOS 27.0", state });
const config = (params?: Record<string, string>) =>
  ({ id: "xcode:App", kind: "xcode", params }) as unknown as RunConfig;

describe("iosSimulatorFor", () => {
  it("prefers the configuration's pinned simulator, then the toolbar's choice, then the first listed", () => {
    useIosSimulators.setState({ list: [sim("BOOTED", "Booted"), sim("OTHER")], preferred: null });
    expect(iosSimulatorFor(config())).toBe("BOOTED");
    useIosSimulators.setState({ preferred: "OTHER" });
    expect(iosSimulatorFor(config())).toBe("OTHER");
    expect(iosSimulatorFor(config({ simulator: "PINNED" }))).toBe("PINNED");
    useIosSimulators.setState({ preferred: "GONE" });
    expect(iosSimulatorFor(config())).toBe("BOOTED");
    useIosSimulators.setState({ list: null });
    expect(iosSimulatorFor(config())).toBeNull();
  });
});

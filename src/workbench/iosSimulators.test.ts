import { describe, expect, it, vi } from "vitest";
import type { IosSimulator, RunConfig } from "@/platform/ipc";
import { iosSimulatorFor, refreshIosSimulators, useIosSimulators } from "./iosSimulators";

vi.mock("./contributions", () => ({ notifications: () => ({ notify: vi.fn() }) }));

const iosSimulators = vi.fn();
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: { iosSimulators: () => iosSimulators() },
}));

const sim = (udid: string, state = "Shutdown"): IosSimulator => ({
  udid,
  name: udid,
  runtime: "iOS 27.0",
  state,
  physical: false,
});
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

describe("refreshIosSimulators", () => {
  it("keeps the chooser hidden when the first listing fails, and reports later failures", async () => {
    useIosSimulators.setState({ root: "/p", list: null, error: null });
    iosSimulators.mockResolvedValueOnce({
      status: "error",
      error: { kind: "unavailable", message: "Restricted Mode" },
    });
    await refreshIosSimulators();
    expect(useIosSimulators.getState()).toMatchObject({ list: null, error: null });

    iosSimulators.mockResolvedValueOnce({ status: "ok", data: [sim("A")] });
    await refreshIosSimulators();
    expect(useIosSimulators.getState()).toMatchObject({ list: [sim("A")], error: null });

    iosSimulators.mockResolvedValueOnce({ status: "error", error: { kind: "unavailable", message: "simctl failed" } });
    await refreshIosSimulators();
    expect(useIosSimulators.getState()).toMatchObject({ list: [sim("A")], error: "simctl failed" });
  });
});

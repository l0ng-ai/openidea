import { describe, expect, it, vi } from "vitest";
import type { IosSimulator, RunConfig } from "@/platform/ipc";
import {
  currentIosSimulator,
  iosSimulatorFor,
  rebootIosSimulator,
  refreshIosSimulators,
  togglePinnedIosSimulator,
  useIosSimulators,
  watchIosSimulators,
} from "./iosSimulators";

const notify = vi.fn();
vi.mock("./contributions", () => ({ notifications: () => ({ notify }) }));

const iosSimulators = vi.fn();
const iosSimulatorShutdown = vi.fn();
const iosSimulatorBoot = vi.fn();
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: {
    iosSimulators: () => iosSimulators(),
    iosSimulatorShutdown: (udid: string) => iosSimulatorShutdown(udid),
    iosSimulatorBoot: (udid: string) => iosSimulatorBoot(udid),
  },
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

describe("currentIosSimulator", () => {
  // Ordered as the backend lists them: booted, then newest runtime, then by name, then devices.
  const named = (udid: string, name: string, runtime = "iOS 27.0", state = "Shutdown") => ({
    ...sim(udid, state),
    name,
    runtime,
  });
  const pad = named("PAD", "iPad (A16)");
  const phone = named("PHONE", "iPhone 18");
  const oldPhone = named("OLD", "iPhone 16", "iOS 18.2");
  const device = { ...named("DEVICE", "iPhone", "iOS 27.0", "Available"), physical: true };

  it("defaults to a booted simulator, then the newest iPhone, as the backend does", () => {
    useIosSimulators.setState({ list: [pad, phone, oldPhone, device], preferred: null });
    expect(currentIosSimulator()?.udid).toBe("PHONE");
    const booted = { ...oldPhone, state: "Booted" };
    useIosSimulators.setState({ list: [booted, pad, phone, device] });
    expect(currentIosSimulator()?.udid).toBe("OLD");
    useIosSimulators.setState({ list: [pad, device] });
    expect(currentIosSimulator()?.udid).toBe("PAD");
  });

  it("keeps the simulator the user picked", () => {
    useIosSimulators.setState({ list: [pad, phone], preferred: "PAD" });
    expect(currentIosSimulator()?.udid).toBe("PAD");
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

describe("watchIosSimulators", () => {
  it("keeps the listing while another mounted copy of the chooser unmounts", async () => {
    iosSimulators.mockResolvedValue({ status: "ok", data: [sim("A")] });
    const first = watchIosSimulators("/app");
    const second = watchIosSimulators("/app");
    first();
    await vi.waitFor(() => expect(useIosSimulators.getState().list).toEqual([sim("A")]));
    expect(useIosSimulators.getState().root).toBe("/app");
    second();
    expect(useIosSimulators.getState()).toMatchObject({ list: null, root: null });
  });
});

describe("togglePinnedIosSimulator", () => {
  it("keeps pins in pin order, per project, across a reload", () => {
    localStorage.clear();
    iosSimulators.mockResolvedValue({ status: "ok", data: [] });
    const stop = watchIosSimulators("/a");
    togglePinnedIosSimulator(sim("B"));
    togglePinnedIosSimulator(sim("A"));
    expect(useIosSimulators.getState().pinned.map((p) => p.udid)).toEqual(["B", "A"]);
    togglePinnedIosSimulator(sim("B"));
    expect(useIosSimulators.getState().pinned.map((p) => p.udid)).toEqual(["A"]);
    stop();

    const again = watchIosSimulators("/a");
    expect(useIosSimulators.getState().pinned).toEqual([{ udid: "A", name: "A", runtime: "iOS 27.0" }]);
    again();
    const other = watchIosSimulators("/b");
    expect(useIosSimulators.getState().pinned).toEqual([]);
    other();
  });

  it("ignores damaged stored pins", () => {
    localStorage.setItem(
      "openidea.ios.pinned:/c",
      JSON.stringify([{ udid: 1 }, null, { udid: "X", name: "X", runtime: "r" }]),
    );
    iosSimulators.mockResolvedValue({ status: "ok", data: [] });
    const stop = watchIosSimulators("/c");
    expect(useIosSimulators.getState().pinned).toEqual([{ udid: "X", name: "X", runtime: "r" }]);
    stop();
  });
});

describe("rebootIosSimulator", () => {
  const ok = { status: "ok", data: null };

  it("shuts the simulator down, boots it again and lists the simulators", async () => {
    const order: string[] = [];
    iosSimulatorShutdown.mockImplementation(async () => (order.push("shutdown"), ok));
    iosSimulatorBoot.mockImplementation(async () => (order.push("boot"), ok));
    iosSimulators.mockImplementation(async () => (order.push("list"), { status: "ok", data: [sim("A", "Booted")] }));
    useIosSimulators.setState({ root: "/p", list: null, busy: null });
    await rebootIosSimulator(sim("A", "Booted"));
    expect(order).toEqual(["shutdown", "boot", "list"]);
    expect(iosSimulatorBoot).toHaveBeenCalledWith("A");
    expect(useIosSimulators.getState().busy).toBeNull();
    expect(notify).not.toHaveBeenCalled();
  });

  it("doesn't boot after a failed shutdown, and says so", async () => {
    iosSimulatorShutdown.mockReset();
    iosSimulatorBoot.mockReset();
    iosSimulatorShutdown.mockResolvedValue({ status: "error", error: { kind: "unavailable", message: "busy" } });
    iosSimulators.mockResolvedValue({ status: "ok", data: [] });
    await rebootIosSimulator(sim("A", "Booted"));
    expect(iosSimulatorBoot).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Could not reboot A", body: "busy" }));
    expect(useIosSimulators.getState().busy).toBeNull();
  });
});

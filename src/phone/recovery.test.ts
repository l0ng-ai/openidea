import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { recoverPhone } from "./recovery";
import { usePhoneRecovery } from "./session";
import type { PhoneSession } from "./route";

const mocks = vi.hoisted(() => ({
  phoneConnect: vi.fn(),
  phoneDisconnect: vi.fn(),
  reopenOnPhone: vi.fn(),
  routeToDesktop: vi.fn(),
  serverStopped: vi.fn(() => false),
  lastPhoneProject: vi.fn(() => "/repo"),
}));

vi.mock("./route", () => ({
  phoneConnect: mocks.phoneConnect,
  phoneDisconnect: mocks.phoneDisconnect,
  reopenOnPhone: mocks.reopenOnPhone,
  routeToDesktop: mocks.routeToDesktop,
  serverStopped: mocks.serverStopped,
}));

vi.mock("./project", () => ({
  lastPhoneProject: mocks.lastPhoneProject,
}));

const baseSession: PhoneSession = {
  connection: 1,
  view: 1,
  transport: "iroh",
  id: "desktop-1",
  desktop: "MacBook",
  host: false,
  commands: ["open_project"],
  os: "macos",
  home: "/Users/dev",
};

describe("recoverPhone", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    useProject.setState({
      project: {
        name: "ideal",
        root: "/repo",
        trusted: true,
        isGit: true,
        settings: {},
      } as never,
    });
    mocks.phoneConnect.mockReset();
    mocks.phoneDisconnect.mockReset();
    mocks.reopenOnPhone.mockReset();
    mocks.routeToDesktop.mockReset();
    mocks.serverStopped.mockReturnValue(false);
    mocks.lastPhoneProject.mockReturnValue("/repo");
  });

  afterEach(() => {
    usePhoneRecovery.setState({ current: null });
    useProject.setState({ project: null });
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("stays silent briefly when offline, shows offline phase after grace period, and resumes when online", async () => {
    Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
    const restored = vi.fn();
    const leave = vi.fn();
    const handle = recoverPhone(baseSession, "/repo", restored, leave);

    expect(usePhoneRecovery.getState().current?.phase).toBe("silent");
    expect(mocks.phoneConnect).not.toHaveBeenCalled();

    vi.advanceTimersByTime(2000);
    expect(usePhoneRecovery.getState().current?.phase).toBe("offline");

    // Waiting 60s offline should not transition to failed.
    vi.advanceTimersByTime(60_000);
    expect(usePhoneRecovery.getState().current?.phase).toBe("offline");

    const nextSession = { ...baseSession, connection: 2 };
    mocks.phoneConnect.mockResolvedValueOnce(nextSession);
    mocks.reopenOnPhone.mockResolvedValueOnce({ root: "/repo", trusted: true });

    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
    window.dispatchEvent(new Event("online"));
    await vi.runAllTimersAsync();

    expect(restored).toHaveBeenCalledWith(nextSession);
    expect(usePhoneRecovery.getState().current).toBeNull();
    handle.stop();
  });

  it("pauses failure deadlines while hidden and allows manual retry during slow phase", async () => {
    mocks.phoneConnect.mockImplementation(() => new Promise(() => {}));
    const restored = vi.fn();
    const leave = vi.fn();
    const handle = recoverPhone(baseSession, "/repo", restored, leave);

    expect(usePhoneRecovery.getState().current?.phase).toBe("silent");
    vi.advanceTimersByTime(2000);
    expect(usePhoneRecovery.getState().current?.phase).toBe("connecting");
    vi.advanceTimersByTime(13_000);
    expect(usePhoneRecovery.getState().current?.phase).toBe("slow");

    // Backgrounding pauses the 30s failure timer.
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(60_000);
    expect(usePhoneRecovery.getState().current?.phase).toBe("slow");

    // Returning to foreground and manually retrying during slow phase aborts the stalled attempt and succeeds.
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    const nextSession = { ...baseSession, connection: 3 };
    mocks.phoneConnect.mockResolvedValueOnce(nextSession);
    mocks.reopenOnPhone.mockResolvedValueOnce({ root: "/repo", trusted: true });
    usePhoneRecovery.getState().current?.retry();
    await vi.runAllTimersAsync();

    expect(restored).toHaveBeenCalledWith(nextSession);
    expect(usePhoneRecovery.getState().current).toBeNull();
    handle.stop();
  });
});

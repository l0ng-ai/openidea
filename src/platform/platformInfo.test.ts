import { afterEach, expect, it, vi } from "vitest";
import { drawsOwnTitleBar, drawsWindowEdge, loadPlatformInfo, usePlatform } from "./platformInfo";

const appInfo = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", () => ({ isTauri: () => true, commands: { appInfo } }));

const initialPlatform = usePlatform.getState();
afterEach(() => usePlatform.setState(initialPlatform));

it.each([
  ["windows", 19045],
  ["windows", 22631],
  ["macos", null],
  ["linux", null],
] as const)("loads %s OS build %s separately from the app version", async (platform, windowsBuildNumber) => {
  appInfo.mockResolvedValue({ platform, windowsBuildNumber, version: "0.1.39", wayland: false });
  await loadPlatformInfo();
  expect(usePlatform.getState()).toMatchObject({ os: platform, windowsBuildNumber, version: "0.1.39" });
});

it("loads the WebKitGTK release on Linux", async () => {
  appInfo.mockResolvedValue({
    platform: "linux",
    windowsBuildNumber: null,
    version: "0.1.60",
    wayland: true,
    webkitVersion: "2.54.4",
  });
  await loadPlatformInfo();
  expect(usePlatform.getState().webkitVersion).toBe("2.54.4");
});

it("keeps platform defaults when the query fails", async () => {
  appInfo.mockRejectedValue(new Error("unavailable"));
  await loadPlatformInfo();
  expect(usePlatform.getState()).toEqual(initialPlatform);
});

it.each([
  [
    { left: ["close", "maximize", "minimize"], right: [] },
    { left: ["close", "maximize", "minimize"], right: [] },
  ],
  [undefined, { left: [], right: ["minimize", "maximize", "close"] }],
])("takes the caption button layout %j from the backend", async (windowButtons, expected) => {
  appInfo.mockResolvedValue({
    platform: "linux",
    windowsBuildNumber: null,
    version: "0.1.46",
    wayland: true,
    windowButtons,
  });
  await loadPlatformInfo();
  expect(usePlatform.getState().windowButtons).toEqual(expected);
});

it("drops the caption buttons when the desktop draws the frame, keeping the page's title bar content", async () => {
  appInfo.mockResolvedValue({
    platform: "linux",
    windowsBuildNumber: null,
    version: "0.1.46",
    wayland: true,
    nativeFrame: true,
    windowButtons: { left: [], right: ["minimize", "maximize", "close"] },
  });
  await loadPlatformInfo();
  expect(usePlatform.getState()).toMatchObject({
    nativeFrame: true,
    framelessTitleBar: true,
    windowButtons: { left: [], right: [] },
  });
});

it("leaves the title bar and edge of an auxiliary window to the desktop's frame", () => {
  const frameless = { ...initialPlatform, os: "linux", overlayTitleBar: false, framelessTitleBar: true };
  expect(drawsOwnTitleBar({ ...frameless, nativeFrame: false })).toBe(true);
  expect(drawsOwnTitleBar({ ...frameless, nativeFrame: true })).toBe(false);
  expect(drawsOwnTitleBar({ ...frameless, framelessTitleBar: false, overlayTitleBar: true })).toBe(true);
  expect(drawsWindowEdge({ ...frameless, nativeFrame: false })).toBe(true);
  expect(drawsWindowEdge({ ...frameless, nativeFrame: true })).toBe(false);
  expect(drawsWindowEdge({ ...frameless, os: "windows" })).toBe(false);
});

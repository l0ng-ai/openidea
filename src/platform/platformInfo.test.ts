import { afterEach, expect, it, vi } from "vitest";
import { loadPlatformInfo, usePlatform } from "./platformInfo";

const appInfo = vi.hoisted(() => vi.fn());
const isDecorated = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", () => ({ isTauri: () => true, commands: { appInfo } }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ isDecorated }) }));

const initialPlatform = usePlatform.getState();
afterEach(() => usePlatform.setState(initialPlatform));

it.each([false, true])("uses the native title bar for decorated X11 windows: %s", async (decorated) => {
  appInfo.mockResolvedValue({ platform: "linux", wayland: false });
  isDecorated.mockResolvedValue(decorated);
  await loadPlatformInfo();
  expect(usePlatform.getState()).toMatchObject({ nativeTitleBar: decorated, framelessTitleBar: !decorated });
});

it("keeps the frameless title bar on Wayland even when GTK decorates the window", async () => {
  appInfo.mockResolvedValue({ platform: "linux", wayland: true });
  await loadPlatformInfo();
  expect(usePlatform.getState()).toMatchObject({ nativeTitleBar: false, framelessTitleBar: true });
});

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

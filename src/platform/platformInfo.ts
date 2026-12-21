import { create } from "zustand";
import { commands, isTauri, type WindowButtonLayout } from "@/platform/ipc";
import { isWebMode } from "@/platform/webBridge";
import { guessOs } from "./osInfo";

interface PlatformInfo {
  /** `macos` | `windows` | `linux` | `web`. */
  os: string;
  version: string | null;
  windowsBuildNumber: number | null;
  /** Native traffic lights overlay the title bar (Tauri, macOS, Overlay style). */
  overlayTitleBar: boolean;
  /** Frameless window: the title bar draws the main menu and caption buttons (Tauri, Windows and Linux). */
  framelessTitleBar: boolean;
  /** The desktop draws the window frame (Linux "native title bar" setting): no caption buttons, resize edges or page-drawn title bar in dialog windows. */
  nativeFrame: boolean;
  /** Linux on a Wayland display: GTK draws the frameless windows' shadow and resize edges. */
  wayland: boolean;
  /** Linux: the WebKitGTK release (`major.minor.micro`) the app runs against. */
  webkitVersion: string | null;
  /** Caption buttons per side of the frameless title bar, left to right (the desktop's layout on Linux). */
  windowButtons: WindowButtonLayout;
}

const DEFAULT_WINDOW_BUTTONS: WindowButtonLayout = { left: [], right: ["minimize", "maximize", "close"] };

export { guessOs } from "./osInfo";

/** Whether WebKitGTK `version` (`major.minor[.micro]`) is `major.minor` or newer. */
export function webkitGtkAtLeast(version: string | null, major: number, minor: number): boolean {
  if (!version) return false;
  const [maj, min] = version.split(".").map(Number);
  return Number.isFinite(maj) && Number.isFinite(min) && (maj! > major || (maj === major && min! >= minor));
}

/** The page draws this window's title bar, rather than leaving it to the desktop's frame. */
export const drawsOwnTitleBar = (s: PlatformInfo) => s.overlayTitleBar || (s.framelessTitleBar && !s.nativeFrame);

/** A hairline marks the edge of a frameless Linux window; the desktop's frame brings its own. */
export const drawsWindowEdge = (s: PlatformInfo) => s.os === "linux" && !s.nativeFrame;

export const usePlatform = create<PlatformInfo>(() => {
  const os = guessOs();
  const desktop = isTauri() && !isWebMode();
  return {
    os,
    version: null,
    windowsBuildNumber: null,
    overlayTitleBar: desktop && os === "macos",
    framelessTitleBar: desktop && (os === "windows" || os === "linux"),
    nativeFrame: false,
    wayland: false,
    webkitVersion: null,
    windowButtons: isWebMode() ? { left: [], right: [] } : DEFAULT_WINDOW_BUTTONS,
  };
});

export async function loadPlatformInfo() {
  if (!isTauri()) return;
  try {
    const info = await commands.appInfo();
    const web = isWebMode();
    const nativeFrame = !web && info.nativeFrame;
    usePlatform.setState({
      os: info.platform,
      version: info.version,
      windowsBuildNumber: info.windowsBuildNumber,
      overlayTitleBar: !web && info.platform === "macos",
      framelessTitleBar: !web && (info.platform === "windows" || info.platform === "linux"),
      nativeFrame,
      wayland: !web && info.wayland,
      webkitVersion: web ? null : (info.webkitVersion ?? null),
      // The desktop's frame carries the caption buttons; the bar keeps the main menu and toolbar.
      windowButtons: web || nativeFrame ? { left: [], right: [] } : (info.windowButtons ?? DEFAULT_WINDOW_BUTTONS),
    });
  } catch {
    /* keep the user-agent guess */
  }
}

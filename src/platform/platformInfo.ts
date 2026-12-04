import { create } from "zustand";
import { commands, isTauri, type WindowButtonLayout } from "@/platform/ipc";
import { isWebMode } from "@/platform/webBridge";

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
  /** Caption buttons per side of the frameless title bar, left to right (the desktop's layout on Linux). */
  windowButtons: WindowButtonLayout;
}

const DEFAULT_WINDOW_BUTTONS: WindowButtonLayout = { left: [], right: ["minimize", "maximize", "close"] };

/** OS from the user agent (before the backend answers, or in a browser). "darwin" must not read as Windows. */
export function guessOs(): "macos" | "windows" | "linux" | "web" {
  if (typeof navigator === "undefined") return "web";
  const ua = navigator.userAgent;
  if (/Mac|darwin/i.test(ua)) return "macos";
  if (/Windows|Win32|Win64/i.test(ua)) return "windows";
  if (/Linux/i.test(ua)) return "linux";
  return "web";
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
      // The desktop's frame carries the caption buttons; the bar keeps the main menu and toolbar.
      windowButtons: web || nativeFrame ? { left: [], right: [] } : (info.windowButtons ?? DEFAULT_WINDOW_BUTTONS),
    });
  } catch {
    /* keep the user-agent guess */
  }
}

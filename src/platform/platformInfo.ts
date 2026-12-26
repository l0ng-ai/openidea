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
  nativeTitleBar: boolean;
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

export const usePlatform = create<PlatformInfo>(() => {
  const os = guessOs();
  const desktop = isTauri() && !isWebMode();
  return {
    os,
    version: null,
    windowsBuildNumber: null,
    overlayTitleBar: desktop && os === "macos",
    framelessTitleBar: desktop && (os === "windows" || os === "linux"),
    nativeTitleBar: false,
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
    let nativeTitleBar = false;
    if (!web && info.platform === "linux" && !info.wayland) {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        nativeTitleBar = await getCurrentWindow().isDecorated();
      } catch {
        // Keep the frameless controls if the window state is unavailable.
      }
    }
    usePlatform.setState({
      os: info.platform,
      version: info.version,
      windowsBuildNumber: info.windowsBuildNumber,
      overlayTitleBar: !web && info.platform === "macos",
      framelessTitleBar: !web && (info.platform === "windows" || (info.platform === "linux" && !nativeTitleBar)),
      nativeTitleBar,
      wayland: !web && info.wayland,
      webkitVersion: web ? null : (info.webkitVersion ?? null),
      windowButtons: web ? { left: [], right: [] } : (info.windowButtons ?? DEFAULT_WINDOW_BUTTONS),
    });
  } catch {
    /* keep the user-agent guess */
  }
}

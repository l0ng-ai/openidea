import { invokeRuntime } from "@/platform/tauriCore";
import { subscribeTheme } from "@/platform/themeWatch";

/** The Android activity owns the area outside the webview, including the status and navigation bars. */
export function installAndroidSystemBars(): () => void {
  if (!navigator.userAgent.includes("Android")) return () => {};

  let previous = "";
  const update = () => {
    // Full-screen gates and sheets cover the workbench frame.
    const surfaces = document.querySelectorAll("[data-phone-bar-surface]");
    const surface = surfaces[surfaces.length - 1] ?? document.body;
    const color = getComputedStyle(surface).backgroundColor;
    if (color === previous) return;
    const match = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(color);
    if (!match) return;
    previous = color;
    void invokeRuntime("phone_system_bars", { color: match.slice(1).map(Number) }).catch(() => {
      if (previous === color) previous = "";
    });
  };
  update();
  const stopTheme = subscribeTheme(update);
  const observer = new MutationObserver(update);
  // Gates mount under #root, full-screen sheets are portalled into body.
  const root = document.getElementById("root");
  if (root) observer.observe(root, { childList: true });
  observer.observe(document.body, { childList: true });
  return () => {
    stopTheme();
    observer.disconnect();
  };
}

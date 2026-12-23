import React, { useEffect, type ComponentType } from "react";
import ReactDOM from "react-dom/client";
import "./styles/global.css";
import { installRepeatedDoubleClick } from "./platform/doubleClick";
import { installErrorLogging, logError } from "./platform/errorLog";
import { installFormFactor } from "./platform/formFactor";
import { installImeKeyGuard } from "./platform/ime";
import { installLongPressContextMenu } from "./platform/longPress";
import { installLinkClicks } from "./platform/openUrl";
import { call, commands, isTauri } from "./platform/ipc";
import { installPageSwipeTracking } from "./platform/pageSwipe";
import { guessOs } from "./platform/platformInfo";
import { installPointerFocus } from "./platform/pointerFocus";
import { installReorderedTapClick } from "./platform/reordered-tap-click";
import { installSmoothWheel } from "./platform/smoothWheel";
import { hideSplash } from "./platform/splash";
import { isWebMode } from "./platform/webBridge";
import { installMiddleClickPasteGuard, installWebKitClipboardGuard } from "./platform/webkitClipboard";
import { installMacCmdInputGuard } from "./platform/webkitCmdInput";
import { prefetchLazyComponents } from "./ui/lazy";
import { installFullscreenEscapeGuard } from "./workbench/fullscreenEscape";
import { installFullscreenDragGuard, installWindowDrag, trackFullscreen } from "./workbench/window-drag";

export type Activate = () => void | (() => void);

export function activateList(what: string, list: ReadonlyArray<readonly [string, Activate]>): () => void {
  const disposers: Array<() => void> = [];
  for (const [name, activate] of list) {
    try {
      const d = activate();
      if (d) disposers.push(d);
    } catch (e) {
      console.error(`${what} of ${name} failed to activate`, e);
    }
  }
  return () => disposers.reverse().forEach((d) => d());
}

export async function installCommonWindowBoot(): Promise<void> {
  const os = guessOs();
  document.documentElement.dataset.os = os;
  const desktop = isTauri() && !isWebMode();
  if (import.meta.env.DEV && desktop) {
    // The Tauri MCP bridge returns eval results via `window.__TAURI__` on Windows/Linux
    // (macOS evaluates natively). Dev only, so release builds keep withGlobalTauri off.
    const [{ invoke }, { emit }] = await Promise.all([import("@tauri-apps/api/core"), import("@tauri-apps/api/event")]);
    (window as unknown as { __TAURI__?: unknown }).__TAURI__ ??= {
      core: { invoke },
      event: { emit },
    };
  }

  installRepeatedDoubleClick();
  // WebKit only (bug 219670 and spurious ⌘-punctuation text insertion). In Chromium (the e2e
  // browser) a scripted double-click stamps its second press like the release before it, which the
  // shim would take for a reordered tap and click twice.
  if (os === "macos" && !/Chrome|Firefox/.test(navigator.userAgent)) {
    installReorderedTapClick();
    installMacCmdInputGuard();
  }
  if (os === "linux" && desktop) {
    installWebKitClipboardGuard();
    installMiddleClickPasteGuard();
  }
  if (desktop) {
    const fullscreen = os !== "macos" ? trackFullscreen() : () => false;
    // On macOS, a double click on the title bar fills the work area; the backend steps the frame
    // once per presented webview frame, because AppKit's own zoom hides the page until the resize
    // ends. On Windows, leave toggleMaximize unset to use native Win32 maximize/restore.
    installWindowDrag({
      toggleMaximize:
        os === "macos"
          ? () => call(commands.windowToggleZoom()).catch((e) => console.warn("cannot zoom the window", e))
          : undefined,
      // Windows title-bar drag must not run in full screen (#6029).
      isFullscreen: os === "windows" ? fullscreen : undefined,
    });
    if (os !== "macos") installFullscreenDragGuard(fullscreen);
  }
  installFormFactor();
  installLongPressContextMenu();
  installPointerFocus();
  installLinkClicks();
  installImeKeyGuard(window, { windowsEditorCommits: os === "windows" });
  // Every window can enter full screen. After the IME guard, before any feature's key handlers: it
  // wraps the Escape they see, while an IME's Escape stays the input method's.
  installFullscreenEscapeGuard();
  installErrorLogging();
  installPageSwipeTracking(window);
  installSmoothWheel(window);
}

export function useWindowWarmup(prefetchLazy: boolean) {
  useEffect(() => {
    hideSplash();
    if (!prefetchLazy) return;
    // The first file opened would otherwise also build the editor setup cold.
    const warm = () => {
      if (!document.querySelector(".cm-editor")) void import("./editor/core/cm/prewarm").then((m) => m.prewarmEditor());
    };
    const idle =
      typeof requestIdleCallback === "function"
        ? requestIdleCallback(warm, { timeout: 2000 })
        : window.setTimeout(warm, 500);
    // Views split out of the start-up bundle load in the background once the UI is up.
    const stopPrefetch = prefetchLazyComponents();
    return () => {
      if (typeof cancelIdleCallback === "function") cancelIdleCallback(idle);
      else window.clearTimeout(idle);
      stopPrefetch();
    };
  }, [prefetchLazy]);
}

export function mountWindowRoot(View: ComponentType, { prefetchLazy = false }: { prefetchLazy?: boolean } = {}): void {
  function App() {
    useWindowWarmup(prefetchLazy);
    return <View />;
  }

  ReactDOM.createRoot(document.getElementById("root") as HTMLElement, {
    onUncaughtError: (error) => {
      logError("Uncaught render error", error);
      window.dispatchEvent(new CustomEvent("openidea:boot-error", { detail: error }));
    },
  }).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

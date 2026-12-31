/**
 * Installed browser discovery and target resolution shared by Web preview, Settings, and Run/Services.
 */
import { create } from "zustand";
import { call, commands, isTauri, type Browser, type BrowserTarget } from "./ipc";
import { hasMachineRoute } from "./tauriCore";
import { isWebMode } from "./webBridge";
import { useWebSettings, type DefaultBrowserSetting } from "./webSettings";

export const KNOWN_BROWSER_NAMES: Readonly<Record<string, string>> = {
  chrome: "Chrome",
  firefox: "Firefox",
  safari: "Safari",
  edge: "Edge",
  brave: "Brave",
  chromium: "Chromium",
};

export function browserDisplayName(id: string, installed: readonly Browser[] = []): string {
  return installed.find((b) => b.id === id)?.name ?? KNOWN_BROWSER_NAMES[id] ?? id;
}

export const useInstalledBrowsers = create<{ list: Browser[] }>(() => ({ list: [] }));

let loading: Promise<Browser[]> | null = null;

/** Discovers installed browsers once per window; callers share the same request. */
export function loadInstalledBrowsers(): Promise<Browser[]> {
  return (loading ??= (async () => {
    if (!isTauri() || isWebMode() || hasMachineRoute()) return [];
    try {
      const list = await call(commands.webBrowsers());
      useInstalledBrowsers.setState({ list });
      return list;
    } catch (e) {
      loading = null;
      console.warn("web browsers", e);
      return [];
    }
  })());
}

export function _resetInstalledBrowsersForTests(): void {
  loading = null;
  useInstalledBrowsers.setState({ list: [] });
}

/**
 * Resolves the concrete browser target to launch:
 * 1. An explicit per-configuration or per-action browser id (`chrome`, `edge`, …)
 * 2. Otherwise the IDE's Default browser setting (`Settings › Tools › Web Browsers and Preview`)
 * 3. Otherwise the operating system's default browser.
 */
export function resolveBrowserTarget(
  explicitBrowser?: string | null,
  defaultBrowser: DefaultBrowserSetting = useWebSettings.getState().defaultBrowser,
): BrowserTarget {
  const override = explicitBrowser?.trim();
  if (override && override !== "default") {
    return { kind: "known", id: override };
  }
  if (defaultBrowser.mode === "detected" && defaultBrowser.browserId?.trim()) {
    return { kind: "known", id: defaultBrowser.browserId.trim() };
  }
  if (defaultBrowser.mode === "custom" && defaultBrowser.customPath?.trim()) {
    return { kind: "custom", path: defaultBrowser.customPath.trim() };
  }
  return { kind: "system" };
}

/** Short human-readable label for the configured default browser, or `null` for System default. */
export function configuredDefaultBrowserName(
  defaultBrowser: DefaultBrowserSetting = useWebSettings.getState().defaultBrowser,
  installed: readonly Browser[] = useInstalledBrowsers.getState().list,
): string | null {
  if (defaultBrowser.mode === "detected" && defaultBrowser.browserId?.trim()) {
    return browserDisplayName(defaultBrowser.browserId.trim(), installed);
  }
  if (defaultBrowser.mode === "custom" && defaultBrowser.customPath?.trim()) {
    const cleaned = defaultBrowser.customPath.trim().replace(/[\\/]+$/, "");
    const base = cleaned.split(/[\\/]/).pop() || cleaned;
    return base.replace(/\.app$/i, "");
  }
  return null;
}

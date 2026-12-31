/**
 * Web browser and preview preferences (Settings › Tools › Web Browsers and Preview):
 * IDE-level, kept in localStorage and picked up by every window through `storage` events.
 */
import { create } from "zustand";

export type DefaultBrowserMode = "system" | "detected" | "custom";

export interface DefaultBrowserSetting {
  mode: DefaultBrowserMode;
  /** Detected browser id (e.g. `chrome`, `edge`, `firefox`) when `mode === "detected"`. */
  browserId?: string;
  /** Executable (or macOS `.app` bundle) path when `mode === "custom"`. */
  customPath?: string;
}

export interface WebSettings {
  /** The floating browser bar (Built-in Preview and browser buttons) in HTML editors. */
  showBrowserPopup: boolean;
  /** Browser used by default when opening web apps and HTML files. */
  defaultBrowser: DefaultBrowserSetting;
}

export const WEB_SETTINGS_KEY = "openidea.web.v1";

const DEFAULT_BROWSER_SETTING: DefaultBrowserSetting = { mode: "system" };

export const DEFAULT_WEB_SETTINGS: WebSettings = {
  showBrowserPopup: true,
  defaultBrowser: DEFAULT_BROWSER_SETTING,
};

function parseDefaultBrowser(raw: unknown): DefaultBrowserSetting {
  if (!raw || typeof raw !== "object") return DEFAULT_BROWSER_SETTING;
  const v = raw as Partial<DefaultBrowserSetting>;
  if (v.mode === "detected" && typeof v.browserId === "string" && v.browserId.trim()) {
    return { mode: "detected", browserId: v.browserId.trim() };
  }
  if (v.mode === "custom" && typeof v.customPath === "string") {
    return { mode: "custom", customPath: v.customPath };
  }
  return DEFAULT_BROWSER_SETTING;
}

/** Settings as stored, validated: unknown values fall back to defaults. */
export function parseWebSettings(raw: string | null | undefined): WebSettings {
  if (!raw) return DEFAULT_WEB_SETTINGS;
  try {
    const v = JSON.parse(raw) as Partial<WebSettings> | null;
    return {
      showBrowserPopup: v?.showBrowserPopup !== false,
      defaultBrowser: parseDefaultBrowser(v?.defaultBrowser),
    };
  } catch {
    return DEFAULT_WEB_SETTINGS;
  }
}

function load(): WebSettings {
  try {
    return parseWebSettings(globalThis.localStorage?.getItem(WEB_SETTINGS_KEY));
  } catch {
    return DEFAULT_WEB_SETTINGS;
  }
}

export const useWebSettings = create<WebSettings>(() => load());

export function updateWebSettings(patch: Partial<WebSettings>) {
  useWebSettings.setState((prev) => ({
    ...prev,
    ...patch,
    ...(patch.defaultBrowser ? { defaultBrowser: parseDefaultBrowser(patch.defaultBrowser) } : {}),
  }));
  try {
    globalThis.localStorage?.setItem(WEB_SETTINGS_KEY, JSON.stringify(useWebSettings.getState()));
  } catch {
    // Storage unavailable: the setting lasts for this session.
  }
}

/** Picks up changes saved by another window (the Settings window). */
export function syncWebSettingsFromStorage(): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === WEB_SETTINGS_KEY) useWebSettings.setState(load(), true);
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

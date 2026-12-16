/**
 * Web preview preferences (Settings › Tools › Web Browsers and Preview):
 * IDE-level, kept in localStorage and picked up by every window through
 * `storage` events.
 */
import { create } from "zustand";

export interface WebSettings {
  /** The floating browser bar (Built-in Preview and browser buttons) in HTML editors. */
  showBrowserPopup: boolean;
}

export const WEB_SETTINGS_KEY = "openidea.web.v1";

export const DEFAULT_WEB_SETTINGS: WebSettings = { showBrowserPopup: true };

/** Settings as stored, validated: unknown values fall back to defaults. */
export function parseWebSettings(raw: string | null | undefined): WebSettings {
  if (!raw) return DEFAULT_WEB_SETTINGS;
  try {
    const v = JSON.parse(raw) as Partial<WebSettings> | null;
    return { showBrowserPopup: v?.showBrowserPopup !== false };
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
  useWebSettings.setState(patch);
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

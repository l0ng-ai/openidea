import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_WEB_SETTINGS,
  parseWebSettings,
  syncWebSettingsFromStorage,
  updateWebSettings,
  useWebSettings,
  WEB_SETTINGS_KEY,
} from "./settings";

afterEach(() => {
  localStorage.clear();
  useWebSettings.setState(DEFAULT_WEB_SETTINGS, true);
  vi.restoreAllMocks();
});

describe("web editor settings", () => {
  it("show the browser popup by default and validate stored values", () => {
    expect(parseWebSettings(null)).toEqual({ showBrowserPopup: true });
    expect(parseWebSettings("not json")).toEqual({ showBrowserPopup: true });
    expect(parseWebSettings("{}")).toEqual({ showBrowserPopup: true });
    expect(parseWebSettings('{"showBrowserPopup":false}')).toEqual({ showBrowserPopup: false });
    expect(parseWebSettings('{"showBrowserPopup":"no"}')).toEqual({ showBrowserPopup: true });
  });

  it("save changes to localStorage and still apply them when storage fails", () => {
    updateWebSettings({ showBrowserPopup: false });
    expect(useWebSettings.getState().showBrowserPopup).toBe(false);
    expect(JSON.parse(localStorage.getItem(WEB_SETTINGS_KEY)!)).toEqual({ showBrowserPopup: false });

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    updateWebSettings({ showBrowserPopup: true });
    expect(useWebSettings.getState().showBrowserPopup).toBe(true);
  });

  it("pick up changes saved by another window through storage events", () => {
    const stop = syncWebSettingsFromStorage();
    try {
      localStorage.setItem(WEB_SETTINGS_KEY, JSON.stringify({ showBrowserPopup: false }));
      window.dispatchEvent(new StorageEvent("storage", { key: "unrelated" }));
      expect(useWebSettings.getState().showBrowserPopup).toBe(true);

      window.dispatchEvent(new StorageEvent("storage", { key: WEB_SETTINGS_KEY }));
      expect(useWebSettings.getState().showBrowserPopup).toBe(false);

      localStorage.setItem(WEB_SETTINGS_KEY, JSON.stringify({ showBrowserPopup: true }));
      window.dispatchEvent(new StorageEvent("storage", { key: WEB_SETTINGS_KEY }));
      expect(useWebSettings.getState().showBrowserPopup).toBe(true);
    } finally {
      stop();
    }
  });
});

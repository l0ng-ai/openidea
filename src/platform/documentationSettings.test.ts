import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DOCUMENTATION_SETTINGS,
  DOCUMENTATION_SETTINGS_KEY,
  documentationSettings,
  parseDocumentationSettings,
  syncDocumentationSettingsFromStorage,
  updateDocumentationSettings,
  useDocumentationSettings,
} from "./documentationSettings";

afterEach(() => {
  localStorage.clear();
  useDocumentationSettings.setState(DEFAULT_DOCUMENTATION_SETTINGS, true);
  vi.restoreAllMocks();
});

describe("documentation settings", () => {
  it("defaults to popup-first off and auto-update on, and validates stored values", () => {
    expect(DEFAULT_DOCUMENTATION_SETTINGS).toEqual({ openInPopup: false, autoUpdate: true });
    expect(parseDocumentationSettings(null)).toEqual(DEFAULT_DOCUMENTATION_SETTINGS);
    expect(parseDocumentationSettings("not json")).toEqual(DEFAULT_DOCUMENTATION_SETTINGS);
    expect(parseDocumentationSettings("null")).toEqual(DEFAULT_DOCUMENTATION_SETTINGS);
    expect(parseDocumentationSettings("{}")).toEqual(DEFAULT_DOCUMENTATION_SETTINGS);
    expect(parseDocumentationSettings('{"openInPopup":"yes","autoUpdate":"no"}')).toEqual(
      DEFAULT_DOCUMENTATION_SETTINGS,
    );
    expect(parseDocumentationSettings('{"openInPopup":true,"autoUpdate":false}')).toEqual({
      openInPopup: true,
      autoUpdate: false,
    });
    expect(parseDocumentationSettings('{"openInPopup":false}')).toEqual({ openInPopup: false, autoUpdate: true });
    expect(parseDocumentationSettings('{"autoUpdate":false}')).toEqual({ openInPopup: false, autoUpdate: false });
  });

  it("saves changes to localStorage and still applies them when storage fails", () => {
    updateDocumentationSettings({ openInPopup: true });
    expect(useDocumentationSettings.getState()).toEqual({ openInPopup: true, autoUpdate: true });
    expect(documentationSettings()).toEqual({ openInPopup: true, autoUpdate: true });
    expect(JSON.parse(localStorage.getItem(DOCUMENTATION_SETTINGS_KEY)!)).toEqual({
      openInPopup: true,
      autoUpdate: true,
    });

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    updateDocumentationSettings({ autoUpdate: false });
    expect(useDocumentationSettings.getState()).toEqual({ openInPopup: true, autoUpdate: false });
  });

  it("picks up changes saved by another window through storage events", () => {
    const stop = syncDocumentationSettingsFromStorage();
    try {
      localStorage.setItem(DOCUMENTATION_SETTINGS_KEY, JSON.stringify({ openInPopup: true, autoUpdate: false }));
      window.dispatchEvent(new StorageEvent("storage", { key: "unrelated" }));
      expect(useDocumentationSettings.getState()).toEqual(DEFAULT_DOCUMENTATION_SETTINGS);

      window.dispatchEvent(new StorageEvent("storage", { key: DOCUMENTATION_SETTINGS_KEY }));
      expect(useDocumentationSettings.getState()).toEqual({ openInPopup: true, autoUpdate: false });

      localStorage.setItem(DOCUMENTATION_SETTINGS_KEY, JSON.stringify({ openInPopup: false, autoUpdate: true }));
      window.dispatchEvent(new StorageEvent("storage", { key: DOCUMENTATION_SETTINGS_KEY }));
      expect(useDocumentationSettings.getState()).toEqual(DEFAULT_DOCUMENTATION_SETTINGS);
    } finally {
      stop();
    }
  });
});

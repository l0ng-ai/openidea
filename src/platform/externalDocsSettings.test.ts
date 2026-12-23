import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EXTERNAL_DOCS_SETTINGS,
  EXTERNAL_DOCS_SETTINGS_KEY,
  externalDocsMappings,
  normalizeExternalDocMappings,
  parseExternalDocsSettings,
  syncExternalDocsSettingsFromStorage,
  updateExternalDocsSettings,
  useExternalDocsSettings,
} from "./externalDocsSettings";

afterEach(() => {
  localStorage.clear();
  useExternalDocsSettings.setState(DEFAULT_EXTERNAL_DOCS_SETTINGS, true);
  vi.restoreAllMocks();
});

describe("external documentation settings", () => {
  it("starts empty and validates stored values", () => {
    expect(parseExternalDocsSettings(null)).toEqual({ mappings: [] });
    expect(parseExternalDocsSettings("not json")).toEqual({ mappings: [] });
    expect(parseExternalDocsSettings("{}")).toEqual({ mappings: [] });
    expect(parseExternalDocsSettings('{"mappings":"numpy"}')).toEqual({ mappings: [] });
    expect(
      parseExternalDocsSettings(
        JSON.stringify({
          mappings: [
            { prefix: " .numpy. ", url: " https://example.com/{name} " },
            { prefix: "", url: "https://example.com/dropped" },
            { prefix: "dropped", url: "" },
            { prefix: 42, url: "https://example.com/dropped" },
            null,
          ],
        }),
      ),
    ).toEqual({ mappings: [{ prefix: "numpy", url: "https://example.com/{name}" }] });
  });

  it("normalizes edited rows", () => {
    expect(
      normalizeExternalDocMappings([
        { prefix: " numpy ", url: " https://example.com/{name} " },
        { prefix: "..", url: "https://example.com/dropped" },
        { prefix: "pandas", url: "   " },
      ]),
    ).toEqual([{ prefix: "numpy", url: "https://example.com/{name}" }]);
    expect(normalizeExternalDocMappings(undefined)).toEqual([]);
    expect(normalizeExternalDocMappings({ prefix: "numpy", url: "https://example.com" })).toEqual([]);
  });

  it("saves changes to localStorage and still applies them when storage fails", () => {
    const mappings = [{ prefix: "numpy", url: "https://docs.example.com/{name}" }];
    updateExternalDocsSettings({ mappings });
    expect(useExternalDocsSettings.getState().mappings).toEqual(mappings);
    expect(externalDocsMappings()).toEqual(mappings);
    expect(JSON.parse(localStorage.getItem(EXTERNAL_DOCS_SETTINGS_KEY)!)).toEqual({ mappings });

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    const next = [{ prefix: "pandas", url: "https://example.com/{qname}" }];
    updateExternalDocsSettings({ mappings: next });
    expect(useExternalDocsSettings.getState().mappings).toEqual(next);
  });

  it("picks up changes saved by another window through storage events", () => {
    const stop = syncExternalDocsSettingsFromStorage();
    try {
      const mappings = [{ prefix: "numpy", url: "https://example.com/{name}" }];
      localStorage.setItem(EXTERNAL_DOCS_SETTINGS_KEY, JSON.stringify({ mappings }));
      window.dispatchEvent(new StorageEvent("storage", { key: "unrelated" }));
      expect(useExternalDocsSettings.getState().mappings).toEqual([]);

      window.dispatchEvent(new StorageEvent("storage", { key: EXTERNAL_DOCS_SETTINGS_KEY }));
      expect(useExternalDocsSettings.getState().mappings).toEqual(mappings);

      localStorage.setItem(EXTERNAL_DOCS_SETTINGS_KEY, JSON.stringify({ mappings: [] }));
      window.dispatchEvent(new StorageEvent("storage", { key: EXTERNAL_DOCS_SETTINGS_KEY }));
      expect(useExternalDocsSettings.getState().mappings).toEqual([]);
    } finally {
      stop();
    }
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import * as ipc from "./ipc";
import { openConfiguredBrowser } from "./openUrl";
import {
  _resetInstalledBrowsersForTests,
  browserDisplayName,
  configuredDefaultBrowserName,
  resolveBrowserTarget,
} from "./webBrowsers";
import {
  DEFAULT_WEB_SETTINGS,
  parseWebSettings,
  updateWebSettings,
  useWebSettings,
  WEB_SETTINGS_KEY,
} from "./webSettings";

afterEach(() => {
  localStorage.clear();
  useWebSettings.setState(DEFAULT_WEB_SETTINGS, true);
  _resetInstalledBrowsersForTests();
  vi.restoreAllMocks();
});

describe("web browser settings and resolution", () => {
  it("migrates legacy v1 settings without defaultBrowser to System default", () => {
    expect(parseWebSettings('{"showBrowserPopup":false}')).toEqual({
      showBrowserPopup: false,
      defaultBrowser: { mode: "system" },
    });
    expect(parseWebSettings('{"defaultBrowser":{"mode":"detected","browserId":"chrome"}}')).toEqual({
      showBrowserPopup: true,
      defaultBrowser: { mode: "detected", browserId: "chrome" },
    });
    expect(parseWebSettings('{"defaultBrowser":{"mode":"custom","customPath":"/opt/browser"}}')).toEqual({
      showBrowserPopup: true,
      defaultBrowser: { mode: "custom", customPath: "/opt/browser" },
    });
    expect(parseWebSettings('{"defaultBrowser":{"mode":"detected","browserId":"   "}}')).toEqual(DEFAULT_WEB_SETTINGS);
  });

  it("resolves explicit configuration browser over Settings default and system fallback", () => {
    expect(resolveBrowserTarget(undefined, { mode: "system" })).toEqual({ kind: "system" });
    expect(resolveBrowserTarget("default", { mode: "detected", browserId: "edge" })).toEqual({
      kind: "known",
      id: "edge",
    });
    expect(resolveBrowserTarget("chrome", { mode: "detected", browserId: "edge" })).toEqual({
      kind: "known",
      id: "chrome",
    });
    expect(resolveBrowserTarget(null, { mode: "custom", customPath: "  /Applications/Arc.app  " })).toEqual({
      kind: "custom",
      path: "/Applications/Arc.app",
    });
    expect(resolveBrowserTarget(null, { mode: "custom", customPath: "   " })).toEqual({ kind: "system" });
  });

  it("formats display names for detected, uninstalled, and custom browsers", () => {
    expect(browserDisplayName("edge", [])).toBe("Edge");
    expect(browserDisplayName("chrome", [{ id: "chrome", name: "Google Chrome", executable: null }])).toBe(
      "Google Chrome",
    );
    expect(configuredDefaultBrowserName({ mode: "system" }, [])).toBeNull();
    expect(configuredDefaultBrowserName({ mode: "detected", browserId: "firefox" }, [])).toBe("Firefox");
    expect(configuredDefaultBrowserName({ mode: "custom", customPath: "/Applications/Arc.app" }, [])).toBe("Arc");
    expect(configuredDefaultBrowserName({ mode: "custom", customPath: "C:\\Browsers\\vivaldi.exe" }, [])).toBe(
      "vivaldi.exe",
    );
  });

  it("launches the resolved browser target through webOpenIn and surfaces fallback results", async () => {
    const tauri = vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    const webOpenIn = vi
      .spyOn(ipc.commands, "webOpenIn")
      .mockResolvedValue({ status: "ok", data: { fellBack: true, fallbackReason: "Edge is not installed" } });
    try {
      updateWebSettings({ defaultBrowser: { mode: "detected", browserId: "edge" } });
      expect(JSON.parse(localStorage.getItem(WEB_SETTINGS_KEY)!)).toEqual({
        showBrowserPopup: true,
        defaultBrowser: { mode: "detected", browserId: "edge" },
      });

      const res = await openConfiguredBrowser("http://localhost:8080/app");
      expect(webOpenIn).toHaveBeenCalledWith("http://localhost:8080/app", { kind: "known", id: "edge" });
      expect(res).toEqual({ fellBack: true, fallbackReason: "Edge is not installed" });

      await openConfiguredBrowser("http://localhost:8080/app", { browser: "chrome" });
      expect(webOpenIn).toHaveBeenLastCalledWith("http://localhost:8080/app", { kind: "known", id: "chrome" });

      expect(await openConfiguredBrowser("javascript:alert(1)")).toBeNull();
    } finally {
      webOpenIn.mockRestore();
      tauri.mockRestore();
    }
  });
});

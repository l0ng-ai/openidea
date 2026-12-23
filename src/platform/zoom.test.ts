import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCommandsRunElsewhere } from "./choosePath";
import { setMachineRoute } from "./tauriCore";

const mocks = vi.hoisted(() => ({
  tauri: false,
  web: false,
  setZoom: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./ipc", () => ({
  isTauri: () => mocks.tauri,
}));

vi.mock("./webBridge", () => ({
  isWebMode: () => mocks.web,
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    setZoom: (...args: unknown[]) => mocks.setZoom(...args),
  }),
}));

import {
  applyPhoneZoom,
  clampPhoneZoom,
  cssZoomFactor,
  isPhoneZoomClient,
  loadPhoneZoom,
  PHONE_ZOOM_EVENT,
  PHONE_ZOOM_KEY,
  prefersNativePhoneZoom,
  resetPhoneZoomForTests,
  savePhoneZoom,
} from "./zoom";

beforeEach(() => {
  localStorage.clear();
  mocks.tauri = false;
  mocks.web = false;
  mocks.setZoom.mockReset().mockResolvedValue(undefined);
  setCommandsRunElsewhere(false);
  setMachineRoute(null);
  resetPhoneZoomForTests();
  document.documentElement.style.removeProperty("zoom");
  document.documentElement.style.removeProperty("--phone-zoom");
});

afterEach(() => {
  vi.restoreAllMocks();
  setCommandsRunElsewhere(false);
  setMachineRoute(null);
  resetPhoneZoomForTests();
  document.documentElement.style.removeProperty("zoom");
  document.documentElement.style.removeProperty("--phone-zoom");
});

describe("mobile zoom helpers", () => {
  it("clamps phone zoom to 80–150% and persists locally", () => {
    expect(clampPhoneZoom(60)).toBe(80);
    expect(clampPhoneZoom(200)).toBe(150);
    expect(clampPhoneZoom("bad")).toBe(100);
    expect(loadPhoneZoom()).toBe(100);

    expect(savePhoneZoom(125)).toBe(125);
    expect(localStorage.getItem(PHONE_ZOOM_KEY)).toBe("125");
    expect(loadPhoneZoom()).toBe(125);

    expect(savePhoneZoom(100)).toBe(100);
    expect(localStorage.getItem(PHONE_ZOOM_KEY)).toBeNull();
    expect(loadPhoneZoom()).toBe(100);
  });

  it("identifies paired mobile clients via commandsRunElsewhere or machineRoute", () => {
    expect(isPhoneZoomClient()).toBe(false);
    setCommandsRunElsewhere(true);
    expect(isPhoneZoomClient()).toBe(true);
    setCommandsRunElsewhere(false);
    setMachineRoute(() => null);
    expect(isPhoneZoomClient()).toBe(true);
  });

  it("uses native WebView zoom on iOS Tauri and CSS zoom with --phone-zoom on Android Tauri", async () => {
    mocks.tauri = true;
    const root = document.documentElement;
    const ua = vi.spyOn(navigator, "userAgent", "get");

    // iOS Tauri: native WKWebView.setPageZoom, no CSS zoom.
    ua.mockReturnValue("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15");
    expect(prefersNativePhoneZoom()).toBe(true);
    applyPhoneZoom(125, root);
    await vi.waitFor(() => expect(mocks.setZoom).toHaveBeenCalledWith(1.25));
    expect(root.style.zoom).toBe("");
    expect(root.style.getPropertyValue("--phone-zoom")).toBe("");

    applyPhoneZoom(100, root);
    await vi.waitFor(() => expect(mocks.setZoom).toHaveBeenCalledWith(1));

    // Android Tauri: wry::zoom is a no-op, so CSS zoom + --phone-zoom + viewport refit event are used.
    mocks.setZoom.mockClear();
    ua.mockReturnValue("Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36");
    expect(prefersNativePhoneZoom()).toBe(false);
    const onZoom = vi.fn();
    window.addEventListener(PHONE_ZOOM_EVENT, onZoom);
    try {
      applyPhoneZoom(125, root);
      expect(mocks.setZoom).not.toHaveBeenCalled();
      expect(root.style.zoom).toBe("1.25");
      expect(root.style.getPropertyValue("--phone-zoom")).toBe("1.25");
      expect(cssZoomFactor(root)).toBe(1.25);
      expect(onZoom).toHaveBeenCalledTimes(1);

      applyPhoneZoom(100, root);
      expect(root.style.zoom).toBe("");
      expect(root.style.getPropertyValue("--phone-zoom")).toBe("");
      expect(cssZoomFactor(root)).toBe(1);
      expect(onZoom).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener(PHONE_ZOOM_EVENT, onZoom);
    }
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCommandsRunElsewhere } from "./choosePath";
import { setMachineRoute } from "./tauriCore";
import {
  applyPhoneZoom,
  clampPhoneZoom,
  cssZoomFactor,
  isPhoneZoomClient,
  loadPhoneZoom,
  PHONE_ZOOM_EVENT,
  PHONE_ZOOM_KEY,
  resetPhoneZoomForTests,
  savePhoneZoom,
} from "./zoom";

beforeEach(() => {
  localStorage.clear();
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

  it("applies CSS zoom, sets --phone-zoom, and dispatches the viewport refit event", () => {
    const root = document.documentElement;
    const onZoom = vi.fn();
    window.addEventListener(PHONE_ZOOM_EVENT, onZoom);
    try {
      applyPhoneZoom(125, root);
      expect(root.style.zoom).toBe("1.25");
      expect(root.style.getPropertyValue("--phone-zoom")).toBe("1.25");
      expect(cssZoomFactor(root)).toBe(1.25);
      expect(onZoom).toHaveBeenCalledTimes(1);

      // Re-applying the same zoom is a no-op.
      applyPhoneZoom(125, root);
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
